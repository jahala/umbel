import type { ActionManifest, AgentProvider, ProviderLaunchSpec, Turn, Usage } from './types.ts';
import {
  addCacheReadTokens,
  addCacheWriteTokens,
  addInputTokens,
  addOutputTokens,
  emptyUsageTotals,
  numberField,
  usageOf,
} from './usage.ts';

// ---------------------------------------------------------------------------
// PLUGIN_SOURCE — bundled opencode JS plugin written verbatim to disk.
//
// Runs inside opencode's JS runtime. Cannot import umbel. All logic is inline.
// No-ops unless UMBEL_STATE and UMBEL_SESSION_ID are set (inert in normal use).
// The first event's sessionID is bound to events/worker-session, once; only
// that session's events act afterwards, so an opencode the worker started (it
// inherits UMBEL_*) cannot fire the worker's stop (umbel#118).
// On session.status {type:"busy"}: touches events/turn-start (a submitted
// prompt started a turn, so send can confirm the input landed).
// On session.status {type:"idle"}: writes events/session-id and touches events/stop.
// On permission.updated: touches events/notification (worker blocked on approval).
// ---------------------------------------------------------------------------

export const PLUGIN_SOURCE = `import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

function eventsDir() {
  const state = process.env.UMBEL_STATE;
  const umbelSession = process.env.UMBEL_SESSION_ID;
  if (!state || !umbelSession) return null;
  return join(state, "sessions", umbelSession, "events");
}

// Bind the first session the plugin sees, then accept only that id. Nothing
// else runs before the worker's first prompt, so the first event is the
// worker's own. An unbound event (no id yet) keeps the old behaviour.
async function forOwnSession(sessionID) {
  const dir = eventsDir();
  if (!dir) return null;
  await mkdir(dir, { recursive: true });
  const bindPath = join(dir, "worker-session");
  let bound = "";
  try {
    bound = (await readFile(bindPath, "utf8")).trim();
  } catch {
    bound = "";
  }
  if (!bound) {
    if (!sessionID) return dir;
    const tmp = bindPath + ".tmp." + process.pid;
    await writeFile(tmp, String(sessionID), "utf8");
    await rename(tmp, bindPath);
    await logLine(dir, "bind");
    return dir;
  }
  if (!sessionID || String(sessionID) !== bound) return null;
  return dir;
}

async function logLine(dir, event) {
  await appendFile(join(dir, "log"), String(Date.now() * 1_000_000) + " " + event + "\\n", "utf8");
}

async function fireTurnStart(dir) {
  await writeFile(join(dir, "turn-start"), "", "utf8");
  await logLine(dir, "turn-start");
}

async function fireStop(dir, sessionID) {
  await writeFile(join(dir, "session-id"), String(sessionID ?? ""), "utf8");
  await writeFile(join(dir, "stop"), "", "utf8");
  await logLine(dir, "stop");
}

async function fireNotification(dir, tool, message) {
  await appendFile(
    join(dir, "notification"),
    JSON.stringify({
      ts: Date.now(),
      hook_event_name: "permission.updated",
      notification_type: "permission",
      message: message ?? null,
      tool_name: tool ?? null,
    }) + "\\n",
    "utf8",
  );
  await logLine(dir, "notify");
}

export const Plugin = async () => ({
  event: async ({ event }) => {
    const sessionID = event?.properties?.sessionID;
    const dir = await forOwnSession(sessionID);
    if (!dir) return;
    if (event?.type === "session.status" && event?.properties?.status?.type === "busy") {
      await fireTurnStart(dir);
    }
    if (event?.type === "session.status" && event?.properties?.status?.type === "idle") {
      await fireStop(dir, sessionID);
    }
    if (event?.type === "permission.updated") {
      await fireNotification(dir, event?.properties?.type, event?.properties?.title);
    }
  },
});

export default Plugin;
`;

// ---------------------------------------------------------------------------
// parseTranscript — parse opencode export JSON, return the current turn's text.
// Pure / total: never throws; returns '' on empty/whitespace/malformed input.
// ---------------------------------------------------------------------------

type JsonObj = Record<string, unknown>;

function parseTranscript(content: string): string {
  const root = parseRoot(content);
  if (root === null) return '';
  return answerOfCurrentTurn(root);
}

// opencode writes one assistant message per step. A step that only calls a tool
// holds step-start/tool/step-finish and no text, so the newest message can be
// empty while the turn already said something. The answer is the newest
// assistant text after the last user message. Reading stops at that user
// message: text before it belongs to the previous turn, and returning it would
// pass an old answer off as the new one.
function answerOfCurrentTurn(root: JsonObj): string {
  const messages = root.messages;
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m === null || typeof m !== 'object') continue;
    const msg = m as JsonObj;
    const info = msg.info;
    if (info === null || typeof info !== 'object') continue;
    const role = (info as JsonObj).role;
    if (role === 'user') return '';
    if (role !== 'assistant') continue;
    const text = extractTextFromParts(msg);
    if (text.length > 0) return text;
  }
  return '';
}

// ---------------------------------------------------------------------------
// extractAssistantMessages — internal helper: return messages whose
// info.role === 'assistant', in order. Never throws; returns [] on malformed.
// ---------------------------------------------------------------------------

function extractAssistantMessages(root: JsonObj): JsonObj[] {
  const messages = root.messages;
  if (!Array.isArray(messages)) return [];
  const result: JsonObj[] = [];
  for (const m of messages) {
    if (m === null || typeof m !== 'object') continue;
    const msg = m as JsonObj;
    const info = msg.info;
    if (info === null || typeof info !== 'object') continue;
    const inf = info as JsonObj;
    if (inf.role === 'assistant') result.push(msg);
  }
  return result;
}

// ---------------------------------------------------------------------------
// extractTextFromParts — internal helper: concatenate type:'text' parts.
// ---------------------------------------------------------------------------

function extractTextFromParts(msg: JsonObj): string {
  const parts = msg.parts;
  if (!Array.isArray(parts)) return '';
  const textParts: string[] = [];
  for (const part of parts) {
    if (part === null || typeof part !== 'object') continue;
    const p = part as JsonObj;
    if (p.type === 'text' && typeof p.text === 'string') {
      textParts.push(p.text);
    }
  }
  return textParts.join('');
}

// ---------------------------------------------------------------------------
// parseRoot — shared JSON parse + root validation. Returns null on malformed.
// ---------------------------------------------------------------------------

function parseRoot(content: string): JsonObj | null {
  if (content.trim().length === 0) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(content);
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== 'object') return null;
  return obj as JsonObj;
}

// ---------------------------------------------------------------------------
// opencodeTurnEnded — does the export already hold the end of the turn?
//
// The plugin's stop comes from session.status idle. opencode also goes idle
// when a turn ends with nothing to hand back (the model answered with an empty
// message), so a stop alone does not promise a final message (umbel#167). A
// turn has ended when the newest message is the assistant's, that message has
// completed (time.completed), it did not stop for a tool, no tool part is still
// running, and it carries text. PURE and total: a shape it cannot read answers
// true, so a read never stalls on a format it cannot judge.
// ---------------------------------------------------------------------------

function toolStillRunning(parts: readonly unknown[]): boolean {
  for (const part of parts) {
    if (part === null || typeof part !== 'object') continue;
    const p = part as JsonObj;
    if (p.type !== 'tool') continue;
    const state = p.state;
    if (state === null || typeof state !== 'object') continue;
    const status = (state as JsonObj).status;
    if (status === 'pending' || status === 'running') return true;
  }
  return false;
}

function hasFinalText(parts: readonly unknown[]): boolean {
  for (const part of parts) {
    if (part === null || typeof part !== 'object') continue;
    const p = part as JsonObj;
    if (p.type === 'text' && typeof p.text === 'string' && p.text.trim().length > 0) return true;
  }
  return false;
}

export function opencodeTurnEnded(content: string): boolean {
  const root = parseRoot(content);
  if (root === null) return true;
  const messages = root.messages;
  if (!Array.isArray(messages)) return true;
  if (messages.length === 0) return false;

  const last = messages[messages.length - 1];
  if (last === null || typeof last !== 'object') return true;
  const msg = last as JsonObj;
  const info = msg.info;
  if (info === null || typeof info !== 'object') return true;
  const inf = info as JsonObj;

  // A prompt after the last answer means a new turn is owed a reply.
  if (inf.role === 'user') return false;
  if (inf.role !== 'assistant') return true;

  const time = inf.time;
  if (time === null || typeof time !== 'object') return true;
  if (typeof (time as JsonObj).completed !== 'number') return false;

  // 'tool-calls' means the run loop continues with another step.
  if (typeof inf.finish !== 'string' || inf.finish === 'tool-calls') return false;

  const parts = msg.parts;
  if (!Array.isArray(parts)) return true;
  if (toolStillRunning(parts)) return false;
  return hasFinalText(parts);
}

// ---------------------------------------------------------------------------
// extractOpencodeTurnsFromContent — pure, total: one Turn per assistant
// message that carries text, in order. A message with no text is a tool step,
// not an answer, so it makes no turn (same rule as parseTranscript). Index is
// 0-based. Text = concatenation of type:'text' parts. Never throws; returns []
// for empty/malformed input.
// ---------------------------------------------------------------------------

export function extractOpencodeTurnsFromContent(content: string): Turn[] {
  const root = parseRoot(content);
  if (root === null) return [];
  return answerMessages(root).map((msg, idx) => ({ index: idx, text: extractTextFromParts(msg) }));
}

// Assistant messages that carry text, in order.
function answerMessages(root: JsonObj): JsonObj[] {
  return extractAssistantMessages(root).filter((msg) => extractTextFromParts(msg).length > 0);
}

// ---------------------------------------------------------------------------
// extractOpencodeActionsFromContent — pure, defensive:
//
// Tool calls, recorded from opencode 1.18.18 (test/fixtures/opencode/), are one
// part each:
//
//   { type: 'tool', tool, state: { status, input, output?, error?, metadata? } }
//
// bash takes input.command; read, edit and write take input.filePath. A failed
// tool has status 'error' and its message in state.error. A shell command that
// exits non-zero stays 'completed' and records the code in metadata.exit, so
// that is read as a failure too. Other tools are counted only.
// ---------------------------------------------------------------------------

function pushUnique(arr: string[], val: string): void {
  if (!arr.includes(val)) arr.push(val);
}

export function extractOpencodeActionsFromContent(content: string): ActionManifest {
  const root = parseRoot(content);
  if (root === null) {
    return {
      toolsUsed: {},
      filesRead: [],
      filesEdited: [],
      filesWritten: [],
      bashCommands: [],
      errors: [],
      finalMessage: '',
      turnCount: 0,
    };
  }

  const toolsUsed: Record<string, number> = {};
  const filesRead: string[] = [];
  const filesEdited: string[] = [];
  const filesWritten: string[] = [];
  const bashCommands: string[] = [];
  const errors: string[] = [];

  const assistants = extractAssistantMessages(root);

  for (const msg of assistants) {
    const parts = msg.parts;
    if (!Array.isArray(parts)) continue;

    for (const part of parts) {
      if (part === null || typeof part !== 'object') continue;
      const p = part as JsonObj;

      if (p.type !== 'tool' || typeof p.tool !== 'string') continue;
      const tool = p.tool;
      toolsUsed[tool] = (toolsUsed[tool] ?? 0) + 1;
      const state = p.state !== null && typeof p.state === 'object' ? (p.state as JsonObj) : null;
      if (state === null) continue;
      const input =
        state.input !== null && typeof state.input === 'object' ? (state.input as JsonObj) : {};
      const filePath = typeof input.filePath === 'string' ? input.filePath : undefined;
      const command = typeof input.command === 'string' ? input.command : undefined;

      if (tool === 'read' && filePath !== undefined) pushUnique(filesRead, filePath);
      else if (tool === 'edit' && filePath !== undefined) pushUnique(filesEdited, filePath);
      else if (tool === 'write' && filePath !== undefined) pushUnique(filesWritten, filePath);
      else if (tool === 'bash' && command !== undefined) bashCommands.push(command);

      if (state.status === 'error') {
        const message = typeof state.error === 'string' ? state.error : '';
        if (message.length > 0) errors.push(message);
        continue;
      }
      const metadata =
        state.metadata !== null && typeof state.metadata === 'object'
          ? (state.metadata as JsonObj)
          : null;
      const exit = metadata !== null && typeof metadata.exit === 'number' ? metadata.exit : 0;
      if (tool === 'bash' && exit !== 0) {
        const output = typeof state.output === 'string' ? state.output.split('\n')[0] : '';
        errors.push(`${command ?? 'command'} exited ${exit}${output !== '' ? `: ${output}` : ''}`);
      }
    }
  }

  return {
    toolsUsed,
    filesRead,
    filesEdited,
    filesWritten,
    bashCommands,
    errors,
    finalMessage: answerOfCurrentTurn(root),
    turnCount: answerMessages(root).length,
  };
}

// ---------------------------------------------------------------------------
// extractOpencodeUsageFromContent — pure, total. An export carries one
// assistant message per API call, each with info.tokens and info.modelID. The
// newest turn is every assistant message after the last user message; older
// turns are excluded. input excludes cache, so it is already the normalized
// uncached count. Never throws; returns undefined for malformed input or no
// token records.
// ---------------------------------------------------------------------------

export function extractOpencodeUsageFromContent(content: string): Usage | undefined {
  const root = parseRoot(content);
  if (root === null) return undefined;
  const messages = root.messages;
  if (!Array.isArray(messages)) return undefined;

  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg === null || typeof msg !== 'object') continue;
    const info = (msg as JsonObj).info;
    if (info !== null && typeof info === 'object' && (info as JsonObj).role === 'user') {
      start = i + 1;
      break;
    }
  }

  const totals = emptyUsageTotals();
  let model: string | undefined;

  for (let i = start; i < messages.length; i++) {
    const msg = messages[i];
    if (msg === null || typeof msg !== 'object') continue;
    const info = (msg as JsonObj).info;
    if (info === null || typeof info !== 'object') continue;
    const inf = info as JsonObj;
    if (inf.role !== 'assistant') continue;
    if (typeof inf.modelID === 'string') model = inf.modelID;
    const tokens = inf.tokens;
    if (tokens === null || typeof tokens !== 'object') continue;
    const t = tokens as JsonObj;
    addInputTokens(totals, numberField(t, 'input'));
    addOutputTokens(totals, numberField(t, 'output'));
    const cache = t.cache !== null && typeof t.cache === 'object' ? (t.cache as JsonObj) : null;
    if (cache !== null) {
      addCacheReadTokens(totals, numberField(cache, 'read'));
      addCacheWriteTokens(totals, numberField(cache, 'write'));
    }
  }

  return usageOf(totals, model);
}

// ---------------------------------------------------------------------------
// OpenCodeProvider
// ---------------------------------------------------------------------------

const opencodeProvider: AgentProvider = {
  name: 'opencode',
  supportsUnattended: true,
  supportsAllowedTools: false,
  permissionModes: [],
  inheritEnv: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT'],

  stopEventName: 'session.status',

  // The plugin touches this on session.status busy, so send can confirm that a
  // submitted prompt started a turn instead of trusting that it landed.
  turnStartEvent: 'turn-start',

  // opencode's TUI shows no startup dialogs in a fresh cwd.
  startupDialogs: [],

  readyMatch: /Ask anything\.\.\.|Build · /,

  buildLaunch(opts): ProviderLaunchSpec {
    const args: string[] = [];
    if (opts.unattended === true) {
      args.push('--auto');
    }
    if (opts.model !== undefined) {
      args.push('-m', opts.model);
    }
    return {
      bin: 'opencode',
      args,
      // The autoupdate check runs asynchronously after launch and opens a
      // modal that holds the keyboard until it is answered. The first prompt
      // then lands on the modal and no turn starts (umbel#116).
      env: { OPENCODE_DISABLE_AUTOUPDATE: '1' },
      // opencode uses a global plugin (installed by installGlobalPlugin), not
      // per-cwd config files. Nothing to write into the session cwd.
      files: [],
    };
  },

  parseTranscript(content: string): string {
    return parseTranscript(content);
  },

  turnEnded(content: string): boolean {
    return opencodeTurnEnded(content);
  },

  exportTranscript(sessionId: string): readonly string[] {
    return ['opencode', 'export', sessionId];
  },

  // opencode binds an unknown -m to whatever provider it falls back to, so a
  // free local model could silently become a paid remote one (umbel#53).
  listModels(bin: string): readonly string[] {
    return [bin, 'models'];
  },

  // `opencode models` reads opencode's local SQLite database. A simultaneous
  // spawn writing it makes the reader exit 1 with this line, and the listing
  // is there a moment later, so spawn retries only this failure (umbel#169).
  busyStoreMatch: /database is locked/,

  extractActions(content: string): ActionManifest {
    return extractOpencodeActionsFromContent(content);
  },

  extractTurns(content: string): Turn[] {
    return extractOpencodeTurnsFromContent(content);
  },

  extractUsage(content: string): Usage | undefined {
    return extractOpencodeUsageFromContent(content);
  },

  globalPlugin: {
    fileName: 'opencode-stop.ts',
    content: PLUGIN_SOURCE,
  },
} as const;

export const OpenCodeProvider: AgentProvider = opencodeProvider;
