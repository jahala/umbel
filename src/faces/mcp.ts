import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Env } from '../core/env.ts';
import type { HostUnreachableError } from '../core/errors.ts';
import { resolveHost } from '../core/host.ts';
import { truncateAssistantText } from '../core/truncate.ts';
import type { Deps } from '../operations/deps.ts';
import { defaultDeps } from '../operations/deps.ts';
import {
  killEverywhere,
  pruneEverywhere,
  type SessionVerbs,
  spawnOn,
  statusEverywhere,
  verbsFor,
} from '../operations/remote.ts';
import type { StatusOpts } from '../operations/status.ts';
import { HELP_TOPICS, helpForTopic } from './mcp-help.ts';
import {
  killRequest,
  pruneRequest,
  spawnRequest,
  type VerbArgs,
  VerbSchemas,
  waitRequest,
} from './verbs.ts';
import { VERSION } from './version.ts';
import { waitPayload } from './wait-report.ts';

// ---------------------------------------------------------------------------
// Agent-facing copy. Exported so tests can snapshot the strings.
// ---------------------------------------------------------------------------

// Always-on context the MCP client renders into the agent's system prompt.
// Kept tight — fork-decision (when to use umbel vs the host's own subagent)
// plus the lifecycle one-liner. Deeper docs go behind umbel_help.
export const SERVER_INSTRUCTIONS = `umbel drives interactive agent CLIs (Claude Code, Codex, Gemini, OpenCode) in tmux — subscription-billed for claude/codex/gemini, bring-any-model (local/free/key) for opencode.

USE umbel when you need: a persistent worker across many turns (review→fix→verify); a different provider than yourself (e.g., you're Claude but want Codex); parallel workers in separate cwds (git worktrees); granular send/wait/read control.

USE your host's subagent/Task tool instead for single-shot research, specialized agent types (Explore, debugger), or context-isolated one-shot results.

Lifecycle: spawn → send → wait → read → (loop or kill). umbel_send does NOT wait — always pair with umbel_wait. Treat wait reason:input as an interrupt, not progress: answer once when expected, but repeated input prompts in one turn usually mean a permission storm or nested workflow — inspect, simplify the task, or kill. Treat dead/connection-closed as failure: capture/logs/status before continuing. Call umbel_help for workflow YAML, provider quirks, or examples.`;

// Per-tool descriptions. Narrow + specific. Lifecycle hints where they
// prevent bugs (send→wait pairing, capture-vs-read).
export const TOOL_DESCRIPTIONS = {
  umbel_spawn:
    'Spawn a worker. `provider` selects claude/codex/gemini/opencode; `host` runs it on a host the user added (default local). Returns the session name to pass to other verbs, which follow the session to its host.',
  umbel_send:
    'Send a prompt and confirm a turn started (opencode and claude wait up to 10s; error if none starts). Returns { sinceMtime } for umbel_wait; 0 is valid before the first stop. Does not wait for the turn.',
  umbel_wait:
    "Block until stop/input/idle/dead/timeout. Call after umbel_send; branch on reason. reason:input means the worker needs a response — send it, then wait again. Pass sinceMtime from umbel_send's result for race-free stop detection across processes.",
  umbel_status:
    'Inspect one session by name, or live sessions if omitted: state (busy/idle/input/alive/dead), model, repo, workspace (branch, commits, changes since spawn), last activity, needsInput + reason, runningCommands.',
  umbel_ls:
    'List live sessions; all=true includes dead ones, and repo=<a path inside a repository> keeps only that repository. Same as umbel_status with no name.',
  umbel_kill:
    'Kill sessions by name (`names`), or select live sessions with `prefix` and/or `repo` (never mixed with names). `dryRun` lists the targets and kills nothing; `purge` removes each directory. Reports each session as killed, already dead or not found.',
  umbel_prune:
    "Sweep tombstones: remove dead sessions' directories and tmux remains. Select with `names`, or `prefix`/`repo` like umbel_kill (never mixed). `dryRun` lists only; `olderThan` (e.g. '24h') spares younger. A live match is reported, never removed.",
  umbel_read:
    "Read the last assistant response. Over 2000 tokens it is cut to head+tail; pass `full:true`, `head`/`tail` (tokens) or `section` ('## Heading') to choose. Call after umbel_wait returns. structuredContent is {text, usage}.",
  umbel_actions:
    'Structured digest of what a worker DID this session (tools used, files touched, errors, final message). Use INSTEAD of umbel_read when you want the summary, not the verbatim response — much smaller payload.',
  umbel_diff:
    'Unified text diff between two turns of a session. Default: latest vs previous. Negative indices count from end. Useful in review→fix loops to see only what changed since last turn.',
  umbel_capture:
    'Snapshot N lines from the tmux pane. Human inspection only — use umbel_read to parse agent output.',
  umbel_logs:
    "Read the session's event log. Each hook appends one line, '<nanosecond timestamp> <event>', where the event is bind, turn-start, stop, notify or sent. For lifecycle debugging.",
  umbel_help:
    'Get umbel reference docs. `topic` ∈ {lifecycle, workflow, providers} for a section; omit for the index.',
} as const;

// ---------------------------------------------------------------------------
// McpToolOpts — context injected into tool handlers
// ---------------------------------------------------------------------------

export interface McpServerOpts {
  env?: Env;
  signal?: AbortSignal;
  deps?: Partial<Deps>;
}

type ToolResult = CallToolResult;

const textResult = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const jsonResult = (value: unknown): ToolResult => textResult(JSON.stringify(value));

// The answer stays the first item; a host that did not answer is a second one
// naming it, so the answer is never short without saying so.
function hostedResult(
  value: unknown,
  unreachable: readonly HostUnreachableError[],
  sessions: string,
): ToolResult {
  const missing = unreachable.map((err) => `${err.message}; its sessions ${sessions}`);
  const { content } = jsonResult(value);
  if (missing.length > 0) content.push({ type: 'text', text: missing.join('\n') });
  return { content };
}

const HelpSchema = z.object({ topic: z.enum(HELP_TOPICS).optional() }).strict();

// The verbs an agent gets as tools. attach, run, mcp and host are for a person
// or a shell.
export interface McpToolHandlers {
  umbel_spawn: (args: VerbArgs<'spawn'>) => Promise<ToolResult>;
  umbel_send: (args: VerbArgs<'send'>) => Promise<ToolResult>;
  umbel_wait: (args: VerbArgs<'wait'>) => Promise<ToolResult>;
  umbel_status: (args: VerbArgs<'status'>) => Promise<ToolResult>;
  umbel_ls: (args: VerbArgs<'ls'>) => Promise<ToolResult>;
  umbel_kill: (args: VerbArgs<'kill'>) => Promise<ToolResult>;
  umbel_prune: (args: VerbArgs<'prune'>) => Promise<ToolResult>;
  umbel_read: (args: VerbArgs<'read'>) => Promise<ToolResult>;
  umbel_actions: (args: VerbArgs<'actions'>) => Promise<ToolResult>;
  umbel_diff: (args: VerbArgs<'diff'>) => Promise<ToolResult>;
  umbel_capture: (args: VerbArgs<'capture'>) => Promise<ToolResult>;
  umbel_logs: (args: { name: string }) => Promise<ToolResult>;
  umbel_help: (args: z.infer<typeof HelpSchema>) => Promise<ToolResult>;
}

// The handlers behind the tools, apart from the transport, so a test can call
// them directly.
export function createMcpTools(opts: McpServerOpts): McpToolHandlers {
  const env = opts.env ?? {};
  const { deps, signal } = opts;
  const d = { ...defaultDeps, ...deps };
  const verbs = (name: string): Promise<SessionVerbs> => verbsFor(name, env, deps);

  const listing = async (args: StatusOpts): Promise<ToolResult> => {
    const { entries, unreachable } = await statusEverywhere({ ...args, env, deps });
    return hostedResult(entries, unreachable, 'are not listed');
  };

  return {
    umbel_spawn: async ({ host, ...args }) => {
      const on = resolveHost(host, await d.hostState.readHosts(env));
      const { session } = await spawnOn(on, { ...spawnRequest(args), env, deps });
      return jsonResult({ name: session.name });
    },

    umbel_send: async ({ name, prompt }) =>
      jsonResult(await (await verbs(name)).send({ name, prompt, env, deps })),

    umbel_wait: async (args) => {
      const { name } = args;
      const wait = { name, env, deps, signal, ...waitRequest(args) };
      return jsonResult(waitPayload(await (await verbs(name)).wait(wait)));
    },

    umbel_status: listing,
    umbel_ls: listing,

    umbel_kill: async (args) =>
      jsonResult(await killEverywhere({ ...killRequest(args), env, deps })),

    umbel_prune: async (args) => {
      const { unreachable, ...swept } = await pruneEverywhere({
        ...pruneRequest(args),
        env,
        deps,
      });
      return hostedResult(swept, unreachable, 'were not pruned');
    },

    umbel_read: async ({ name, ...window }) => {
      const { text, usage } = await (await verbs(name)).read({ name, env, deps });
      const shown = truncateAssistantText(text, window);
      // A client that is given structured content may show that alone, so the
      // answer is in both (umbel#183).
      return { ...textResult(shown), structuredContent: { text: shown, usage } };
    },

    umbel_actions: async ({ name }) =>
      textResult(await (await verbs(name)).actions({ name, env, deps })),

    umbel_diff: async (args) =>
      textResult(await (await verbs(args.name)).diff({ ...args, env, deps })),

    umbel_capture: async (args) =>
      textResult((await (await verbs(args.name)).capture({ ...args, env, deps })).text),

    umbel_logs: async ({ name }) => textResult(await (await verbs(name)).logs({ name, env, deps })),

    umbel_help: async ({ topic }) => textResult(helpForTopic(topic)),
  };
}

// ---------------------------------------------------------------------------
// runMcpServer: the tools on stdio
// ---------------------------------------------------------------------------

// Whole object schemas, not their shapes: a shape would be wrapped in a schema
// of the SDK's own, which drops the fields it does not know (umbel#181).
export function createMcpServer(opts: McpServerOpts): McpServer {
  const tools = createMcpTools(opts);
  const server = new McpServer(
    { name: 'umbel', version: VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  const register = <S extends z.AnyZodObject>(
    name: keyof typeof TOOL_DESCRIPTIONS,
    inputSchema: S,
    handler: (args: z.infer<S>) => Promise<ToolResult>,
  ): void => {
    server.registerTool<z.ZodRawShape, z.AnyZodObject>(
      name,
      { description: TOOL_DESCRIPTIONS[name], inputSchema },
      (args) => handler(args as z.infer<S>),
    );
  };
  register('umbel_spawn', VerbSchemas.spawn, tools.umbel_spawn);
  register('umbel_send', VerbSchemas.send, tools.umbel_send);
  register('umbel_wait', VerbSchemas.wait, tools.umbel_wait);
  register('umbel_status', VerbSchemas.status, tools.umbel_status);
  register('umbel_ls', VerbSchemas.ls, tools.umbel_ls);
  register('umbel_kill', VerbSchemas.kill, tools.umbel_kill);
  register('umbel_prune', VerbSchemas.prune, tools.umbel_prune);
  register('umbel_read', VerbSchemas.read, tools.umbel_read);
  register('umbel_actions', VerbSchemas.actions, tools.umbel_actions);
  register('umbel_diff', VerbSchemas.diff, tools.umbel_diff);
  register('umbel_capture', VerbSchemas.capture, tools.umbel_capture);
  register('umbel_logs', VerbSchemas.logs.omit({ follow: true }).strict(), tools.umbel_logs);
  register('umbel_help', HelpSchema, tools.umbel_help);
  return server;
}

export async function runMcpServer(opts: McpServerOpts): Promise<void> {
  const server = createMcpServer(opts);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Block until the session ends, then return so main.ts can process.exit().
  //
  // CRITICAL: the MCP SDK's StdioServerTransport registers only 'data'/'error'
  // listeners on stdin — it does NOT watch for 'end'/'close', and its onclose
  // only fires on an explicit transport.close(). So when the parent (the MCP
  // client) dies, stdin hits EOF but nothing here would notice: the process
  // would stay alive on this Promise AND leave stdin flowing on an EOF'd pipe,
  // busy-looping a CPU core. We must detect EOF ourselves.
  //
  // Resolve on ANY of: stdin end/close (parent death), SIGINT/SIGTERM, or an
  // injected opts.signal (used by in-proc tests).
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };

    if (opts.signal !== undefined) {
      if (opts.signal.aborted) {
        done();
        return;
      }
      opts.signal.addEventListener('abort', done, { once: true });
    }

    process.stdin.once('end', done);
    process.stdin.once('close', done);
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
    // stdin must be flowing/resumed for 'end' to fire on EOF. The transport's
    // 'data' listener already resumed it, but resume() is idempotent + safe.
    process.stdin.resume();
  });

  // Clean shutdown: removes the transport's stdin listeners and pauses stdin
  // so the fd stops being polled. Best-effort — we're exiting regardless.
  await transport.close().catch(() => undefined);
}
