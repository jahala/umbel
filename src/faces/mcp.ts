import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Env } from '../core/env.ts';
import { UmbelUsageError } from '../core/errors.ts';
import { resolveHost } from '../core/host.ts';
import { truncateAssistantText } from '../core/truncate.ts';
import type { Deps } from '../operations/deps.ts';
import { defaultDeps } from '../operations/deps.ts';
import { killEverywhere, statusEverywhere } from '../operations/hosts/fleet.ts';
import { spawnOn } from '../operations/hosts/spawn.ts';
import { type SessionVerbs, verbsFor } from '../operations/hosts/verbs.ts';
import { HELP_TOPICS, helpForTopic } from './mcp-help.ts';
import {
  killRequest,
  ReadToolSchema,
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

// In the context of every agent that has umbel connected, before anyone speaks,
// so it holds only what an agent needs to choose umbel and not misuse it. The
// budget is in test/integration/garden.test.ts. The rest is behind umbel_help.
export const SERVER_INSTRUCTIONS = `umbel runs other agent CLIs (claude, codex, gemini, opencode, agy) as workers in tmux.

USE umbel for a worker that lives across turns, another provider, or parallel workers in their own worktrees. USE your host's subagent for one-shot research.

Lifecycle: spawn, send, wait, read, then repeat or kill. umbel_send does NOT wait: pair it with umbel_wait. umbel_help has examples, providers and workflows.`;

export const TOOL_DESCRIPTIONS = {
  umbel_spawn:
    'Start a worker in `cwd`. `unattended`: no permission prompts. `readOnly`: writes only to scratch. `clean`: no personal setup (claude). Pass a secret in `env` as {fromEnv: NAME}. `host`: see umbel_help.',
  umbel_send:
    'Send a prompt. Returns sinceMtime, to pass to umbel_wait. An error means no turn started.',
  umbel_wait:
    "Wait for the turn to end, then branch on `reason`. input: it asks something. Answer with umbel_send and wait again; if it keeps asking, look first. dead: it failed. Times: '10m'.",
  umbel_status:
    'One worker, or all live ones: state, needsInput, model, workspace changes, running commands. `all` adds dead ones.',
  umbel_read:
    'See a worker. view: answer (its last reply, cut when long unless `full`), actions (tools, files, errors), diff (between turns), screen (last `lines`; never parse it), log (events).',
  umbel_kill:
    'End workers by `names`, or live ones by `prefix`/`repo`. `dryRun` only lists; `purge` also deletes records.',
  umbel_help: 'Reference by topic.',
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

// The fields of umbel_read that belong to a view, by the schema of the verb
// behind it. One that belongs to another view is refused: ignoring it would
// answer something other than what was asked.
function fieldsOf<S extends z.ZodObject>(view: string, schema: S, given: object): z.infer<S> {
  const fields = schema.safeParse(given);
  if (fields.success) return fields.data;
  const why = fields.error.issues.map((issue) => issue.message).join('; ');
  throw new UmbelUsageError(
    `umbel_read with view=${view} takes ${Object.keys(schema.shape).join(', ')}: ${why}`,
  );
}

const HelpSchema = z.object({ topic: z.enum(HELP_TOPICS).optional() }).strict();

// The verbs an agent gets as tools. prune, attach, run, mcp and host are for a
// person or a shell.
export interface McpToolHandlers {
  umbel_spawn: (args: VerbArgs<'spawn'>) => Promise<ToolResult>;
  umbel_send: (args: VerbArgs<'send'>) => Promise<ToolResult>;
  umbel_wait: (args: VerbArgs<'wait'>, cancelled: AbortSignal) => Promise<ToolResult>;
  umbel_status: (args: VerbArgs<'status'>) => Promise<ToolResult>;
  umbel_kill: (args: VerbArgs<'kill'>) => Promise<ToolResult>;
  umbel_read: (args: z.infer<typeof ReadToolSchema>) => Promise<ToolResult>;
  umbel_help: (args: z.infer<typeof HelpSchema>) => Promise<ToolResult>;
}

// The handlers behind the tools, apart from the transport, so a test can call
// them directly.
function createMcpTools(opts: McpServerOpts): McpToolHandlers {
  const env = opts.env ?? {};
  const { deps } = opts;
  const d = { ...defaultDeps, ...deps };
  const verbs = (name: string): Promise<SessionVerbs> => verbsFor(name, env, deps);

  return {
    umbel_spawn: async ({ host, ...args }) => {
      const on = resolveHost(host, await d.hostState.readHosts(env));
      const { session } = await spawnOn(on, { ...spawnRequest(args), env, deps });
      return jsonResult({ name: session.name });
    },

    umbel_send: async ({ name, prompt }) =>
      jsonResult(await (await verbs(name)).send({ name, prompt, env, deps })),

    // A client that gives up on the call cancels it. A wait that ran on would hear
    // the worker's next question and tell nobody.
    umbel_wait: async (args, cancelled) => {
      const { name } = args;
      const signal =
        opts.signal === undefined ? cancelled : AbortSignal.any([opts.signal, cancelled]);
      const wait = { name, env, deps, signal, ...waitRequest(args) };
      return jsonResult(waitPayload(await (await verbs(name)).wait(wait)));
    },

    // The answer stays the first item. A host that did not answer is a second one
    // naming it, so a listing is never short without saying so.
    umbel_status: async (args) => {
      const { entries, unreachable } = await statusEverywhere({ ...args, env, deps });
      const { content } = jsonResult(entries);
      const missing = unreachable.map((err) => `${err.message}; its sessions are not listed`);
      if (missing.length > 0) content.push({ type: 'text', text: missing.join('\n') });
      return { content };
    },

    umbel_kill: async (args) =>
      jsonResult((await killEverywhere({ ...killRequest(args), env, deps })).results),

    umbel_read: async ({ view, ...given }) => {
      const at = { name: given.name, env, deps };
      const worker = await verbs(given.name);
      switch (view) {
        case 'answer': {
          const { name: _, ...window } = fieldsOf(view, VerbSchemas.read, given);
          const { text, usage } = await worker.read(at);
          const shown = truncateAssistantText(text, window);
          // A client that is given structured content may show that alone, so the
          // answer is in both (umbel#183).
          return { ...textResult(shown), structuredContent: { text: shown, usage } };
        }
        case 'actions':
          fieldsOf(view, VerbSchemas.actions, given);
          return textResult(await worker.actions(at));
        case 'diff':
          return textResult(
            await worker.diff({ ...at, ...fieldsOf(view, VerbSchemas.diff, given) }),
          );
        case 'screen': {
          const { lines } = fieldsOf(view, VerbSchemas.capture, given);
          return textResult((await worker.capture({ ...at, lines })).text);
        }
        case 'log':
          fieldsOf(view, VerbSchemas.logs, given);
          return textResult(await worker.logs(at));
      }
    },

    umbel_help: async ({ topic }) => textResult(helpForTopic(topic)),
  };
}

// ---------------------------------------------------------------------------
// runMcpServer: the tools on stdio
// ---------------------------------------------------------------------------

// The schema an agent is shown: fields, types, choices and what is required.
// Limits, patterns and empty defaults stay out, since the server refuses a bad
// value in words anyway and every agent pays for each character here.
function shownSchema(schema: z.ZodObject): Tool['inputSchema'] {
  const { $schema: _, ...shown } = z.toJSONSchema(schema, {
    io: 'input',
    override: ({ jsonSchema: json }) => {
      for (const limit of LIMITS) delete json[limit];
      if (json.default === false || json.default === '.' || Array.isArray(json.default)) {
        delete json.default;
      }
    },
  });
  return shown as Tool['inputSchema'];
}

const LIMITS = [
  'pattern',
  'minLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'propertyNames',
] as const;

// Whole object schemas, not their shapes: a shape would be wrapped in a schema
// of the SDK's own, which drops the fields it does not know (umbel#181).
export function createMcpServer(opts: McpServerOpts): McpServer {
  const tools = createMcpTools(opts);
  const server = new McpServer(
    { name: 'umbel', version: VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  const listed: Tool[] = [];
  const register = <S extends z.ZodObject>(
    name: keyof typeof TOOL_DESCRIPTIONS,
    inputSchema: S,
    handler: (args: z.infer<S>, cancelled: AbortSignal) => Promise<ToolResult>,
  ): void => {
    listed.push({
      name,
      description: TOOL_DESCRIPTIONS[name],
      inputSchema: shownSchema(inputSchema),
    });
    server.registerTool<z.ZodObject, z.ZodObject>(
      name,
      { description: TOOL_DESCRIPTIONS[name], inputSchema },
      (args, { signal }) => handler(args as z.infer<S>, signal),
    );
  };
  register('umbel_spawn', VerbSchemas.spawn, tools.umbel_spawn);
  register('umbel_send', VerbSchemas.send, tools.umbel_send);
  register('umbel_wait', VerbSchemas.wait, tools.umbel_wait);
  register('umbel_status', VerbSchemas.status, tools.umbel_status);
  register('umbel_kill', VerbSchemas.kill, tools.umbel_kill);
  register('umbel_read', ReadToolSchema, tools.umbel_read);
  register('umbel_help', HelpSchema, tools.umbel_help);
  // In place of the SDK's own list, which shows every limit.
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listed }));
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
