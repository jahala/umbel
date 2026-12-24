import { basename, dirname, join } from 'node:path';
import { buildSettingsJson } from './claude-settings.ts';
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
// The input box
// ---------------------------------------------------------------------------

const RULE = /^─{10,}/;
const squash = (text: string): string => text.replace(/\s+/g, '');

// PURE. What claude's input box holds: the rows between the last two rules on
// the screen, the first one behind its ❯. Undefined when there is no box, as
// while a dialog has the keyboard.
function inputBox(screen: string): string | undefined {
  const lines = screen.split('\n').map((line) => line.trimEnd());
  const bottom = lines.findLastIndex((line) => RULE.test(line));
  const top = lines.slice(0, Math.max(bottom, 0)).findLastIndex((line) => RULE.test(line));
  const rows = lines.slice(top + 1, bottom);
  if (top === -1 || rows[0]?.startsWith('❯') !== true) return undefined;
  return rows
    .map((row) => row.replace(/^❯?\s*/, ''))
    .join(' ')
    .trim();
}

// PURE. The box also shows text nobody typed: a placeholder before the first
// turn and a suggested next prompt after each one. Only the prompt itself, or
// the token a long paste is shown as, counts as still pending.
function claudePendingInput(screen: string, prompt: string): string | undefined {
  const held = inputBox(screen);
  if (held === undefined || held === '') return undefined;
  const isPrompt = squash(prompt).startsWith(squash(held));
  return isPrompt || held.startsWith('[Pasted text') ? held : undefined;
}

// ---------------------------------------------------------------------------
// Internal JSONL parsing — extracted from adapters/jsonl.ts logic
// ---------------------------------------------------------------------------

type JsonObj = Record<string, unknown>;

function parseLine(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractTextFromContent(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (item !== null && typeof item === 'object') {
        const block = item as JsonObj;
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        }
      }
    }
    return parts.length > 0 ? parts.join('') : null;
  }
  return null;
}

function extractText(entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const obj = entry as JsonObj;

  // Shape A: { message: { role: 'assistant', content: [...] } }
  const msgField = obj.message;
  if (msgField !== null && typeof msgField === 'object') {
    const msg = msgField as JsonObj;
    if (msg.role === 'assistant') {
      return extractTextFromContent(msg.content);
    }
  }

  // Shape B: { role: 'assistant', content: '...' or [...] }
  if (obj.role === 'assistant') {
    return extractTextFromContent(obj.content);
  }

  return null;
}

function isRoleEntry(entry: unknown, role: 'assistant' | 'user'): boolean {
  if (entry === null || typeof entry !== 'object') return false;
  const obj = entry as JsonObj;
  // Claude Code 2.1.306 records each request it sends: api-request, and
  // api-request-blob entries that copy the request's messages, role and all. A
  // copy is not a message: read as a prompt, one split a turn and dropped its
  // first answer's usage (umbel#78).
  if (typeof obj.type === 'string' && obj.type.startsWith('api-request')) return false;

  // Shape A: message.role
  const msg = obj.message;
  if (msg !== null && typeof msg === 'object') {
    const m = msg as JsonObj;
    if (m.role === role) return true;
  }

  // Shape B: role
  if (obj.role === role) return true;

  // Shape C: type, where a prompt may be recorded as 'human'
  return obj.type === role || (role === 'user' && obj.type === 'human');
}

function isAssistantEntry(entry: unknown): boolean {
  return isRoleEntry(entry, 'assistant');
}

// Extract the last assistant group from Claude JSONL content.
// Mirrors readLastAssistantGroup in adapters/jsonl.ts.
function extractLastAssistantGroup(content: string): string {
  const lines = content.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return '';

  const entries: unknown[] = [];
  for (const line of lines) {
    const parsed = parseLine(line);
    // Skip malformed lines (non-throwing — parseTranscript is pure)
    if (parsed !== null) {
      entries.push(parsed);
    }
  }

  // Claude appends metadata entries (system, last-prompt, ai-title,
  // permission-mode) AFTER the assistant response. Find the last assistant
  // entry's index, then walk backward while still in an assistant run.
  let lastAssistantIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isAssistantEntry(entries[i])) {
      lastAssistantIdx = i;
      break;
    }
  }

  if (lastAssistantIdx === -1) return '';

  const lastGroup: unknown[] = [];
  for (let i = lastAssistantIdx; i >= 0; i--) {
    const entry = entries[i];
    if (isAssistantEntry(entry)) {
      lastGroup.unshift(entry);
    } else {
      break;
    }
  }

  if (lastGroup.length === 0) return '';

  const textParts: string[] = [];
  for (const entry of lastGroup) {
    const t = extractText(entry);
    if (t !== null) {
      textParts.push(t);
    }
  }

  return textParts.join('');
}

// ---------------------------------------------------------------------------
// Action / Turn extraction (pure)
// ---------------------------------------------------------------------------

function getStopReason(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== 'object') return undefined;
  const obj = entry as JsonObj;
  // Shape A: { message: { stop_reason: ... } }
  const msg = obj.message;
  if (msg !== null && typeof msg === 'object') {
    const m = msg as JsonObj;
    if (typeof m.stop_reason === 'string') return m.stop_reason;
  }
  // Shape B: top-level stop_reason
  if (typeof obj.stop_reason === 'string') return obj.stop_reason;
  return undefined;
}

function getContentBlocks(entry: unknown): readonly unknown[] {
  if (entry === null || typeof entry !== 'object') return [];
  const obj = entry as JsonObj;
  // Shape A: message.content[]
  const msg = obj.message;
  if (msg !== null && typeof msg === 'object') {
    const m = msg as JsonObj;
    if (Array.isArray(m.content)) return m.content;
  }
  // Shape B: content[] at top level
  if (Array.isArray(obj.content)) return obj.content;
  return [];
}

function parseAllEntries(content: string): unknown[] {
  const lines = content.split('\n').filter((l) => l.trim().length > 0);
  const entries: unknown[] = [];
  for (const line of lines) {
    const parsed = parseLine(line);
    if (parsed !== null) entries.push(parsed);
  }
  return entries;
}

// Claude writes one entry per content block and copies the whole message's
// stop_reason onto every one of them, so a flushed thinking block of the final
// message already reads end_turn. What proves the turn over is its closing text:
// the last assistant entry is a text block from a message that did not stop for
// a tool, with no prompt or tool result after it. Between a turn's closing text
// and the next prompt claude writes only bookkeeping entries, so a user entry
// found first means a reply is still owed, even when the newest closing text on
// disk is the previous turn's.
function turnEndedIn(content: string): boolean {
  const entries = parseAllEntries(content);
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (isRoleEntry(entry, 'user')) return false;
    if (!isAssistantEntry(entry)) continue;
    const blocks = getContentBlocks(entry);
    // Content that is neither blocks nor a string cannot be judged, and must not
    // hold a read for the whole settle window.
    if (blocks.length === 0 && extractText(entry) === null) return true;
    const last = blocks[blocks.length - 1];
    const isText =
      blocks.length === 0 ||
      (last !== null && typeof last === 'object' && (last as JsonObj).type === 'text');
    const stop = getStopReason(entry);
    return isText && stop !== undefined && stop !== 'tool_use';
  }
  return false;
}

// Claude writes an api-request entry as it sends a request, and the answer as
// following assistant entries. So the newest entry that is either one decides:
// the request still last means nothing has answered it (umbel#117). Entries
// between them (tool results, metadata with no timestamp) say nothing either
// way. Only type 'assistant' is an answer: an api-request-blob holds a copy of
// a message's content and is not a new one. Verified against Claude Code
// 2.1.306. Subagent transcripts carry no api-request entries, so a subagent's
// own request is invisible here; the idle net's subagent writes are its only
// sign of life. Lines are parsed from the end and only until one decides, since
// status asks this of every live worker and a transcript can run to megabytes.
function requestInFlightIn(content: string): string | undefined {
  const lines = content.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    if (line.trim().length === 0) continue;
    const entry = parseLine(line);
    if (entry === null || typeof entry !== 'object') continue;
    const obj = entry as JsonObj;
    if (obj.type === 'assistant') return undefined;
    if (obj.type === 'api-request') {
      return typeof obj.timestamp === 'string' ? obj.timestamp : undefined;
    }
  }
  return undefined;
}

function pushUnique(arr: string[], val: string): void {
  if (!arr.includes(val)) arr.push(val);
}

function extractToolResultErrorText(block: JsonObj): string {
  // Content may be a string OR an array of {type:'text', text:string} blocks.
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) {
    const parts: string[] = [];
    for (const sub of block.content) {
      if (sub !== null && typeof sub === 'object') {
        const s = sub as JsonObj;
        if (s.type === 'text' && typeof s.text === 'string') parts.push(s.text);
      }
    }
    return parts.join('');
  }
  return '';
}

// Pure: extract a normalized action manifest from a Claude JSONL transcript.
// Total — never throws on malformed input; missing fields produce empty
// counts/lists, not exceptions.
export function extractActionsFromContent(content: string): ActionManifest {
  const entries = parseAllEntries(content);

  const toolsUsed: Record<string, number> = {};
  const filesRead: string[] = [];
  const filesEdited: string[] = [];
  const filesWritten: string[] = [];
  const bashCommands: string[] = [];
  const errors: string[] = [];
  let turnCount = 0;

  for (const entry of entries) {
    if (isAssistantEntry(entry) && getStopReason(entry) === 'end_turn') {
      turnCount++;
    }

    for (const block of getContentBlocks(entry)) {
      if (block === null || typeof block !== 'object') continue;
      const b = block as JsonObj;

      if (b.type === 'tool_use' && typeof b.name === 'string') {
        const toolName = b.name;
        toolsUsed[toolName] = (toolsUsed[toolName] ?? 0) + 1;

        const input = b.input;
        if (input !== null && typeof input === 'object') {
          const inp = input as JsonObj;
          const filePath = typeof inp.file_path === 'string' ? inp.file_path : undefined;
          const command = typeof inp.command === 'string' ? inp.command : undefined;

          if (toolName === 'Read' && filePath !== undefined) pushUnique(filesRead, filePath);
          else if ((toolName === 'Edit' || toolName === 'MultiEdit') && filePath !== undefined)
            pushUnique(filesEdited, filePath);
          else if (toolName === 'Write' && filePath !== undefined)
            pushUnique(filesWritten, filePath);
          else if (toolName === 'Bash' && command !== undefined) bashCommands.push(command);
        }
      }

      if (b.type === 'tool_result' && b.is_error === true) {
        const errMsg = extractToolResultErrorText(b);
        if (errMsg.length > 0) errors.push(errMsg);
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
    finalMessage: extractLastAssistantGroup(content),
    turnCount,
  };
}

// Pure: split the transcript into completed turns. Each turn's `text` is the
// content of the assistant entry that carried stop_reason: end_turn (i.e. the
// turn's final message — matches parseTranscript's notion of "final"). Earlier
// assistant entries within the same turn (those that carried tool_use and
// ended in stop_reason: tool_use) are not surfaced as their own turns.
export function extractTurnsFromContent(content: string): Turn[] {
  const entries = parseAllEntries(content);
  const turns: Turn[] = [];
  let idx = 0;
  for (const entry of entries) {
    if (isAssistantEntry(entry) && getStopReason(entry) === 'end_turn') {
      const text = extractText(entry) ?? '';
      turns.push({ index: idx, text });
      idx++;
    }
  }
  return turns;
}

// ---------------------------------------------------------------------------
// Usage extraction (pure)
// ---------------------------------------------------------------------------

// A user entry carrying a tool result continues the turn; only a user entry
// with no tool result begins a new one. Without this, a turn's several API
// answers would be read as separate turns and all but the last dropped.
function isPromptEntry(entry: unknown): boolean {
  if (!isRoleEntry(entry, 'user')) return false;
  return !getContentBlocks(entry).some(
    (block) =>
      block !== null && typeof block === 'object' && (block as JsonObj).type === 'tool_result',
  );
}

// Claude copies the whole message's usage onto every per-block entry, so a
// message counted twice would double the turn. The newest completed turn is the
// last closing text entry and the prompt before it; a turn still being written
// after that entry is ignored, so its partial usage is never reported.
export function extractClaudeUsageFromContent(content: string): Usage | undefined {
  const entries = parseAllEntries(content);

  let closeIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!isAssistantEntry(entry)) continue;
    const blocks = getContentBlocks(entry);
    if (blocks.length === 0 && extractText(entry) === null) continue;
    const last = blocks[blocks.length - 1];
    const isText =
      blocks.length === 0 ||
      (last !== null && typeof last === 'object' && (last as JsonObj).type === 'text');
    const stop = getStopReason(entry);
    if (isText && stop !== undefined && stop !== 'tool_use') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return undefined;

  let startIdx = 0;
  for (let i = closeIdx; i >= 0; i--) {
    if (isPromptEntry(entries[i])) {
      startIdx = i;
      break;
    }
  }

  const totals = emptyUsageTotals();
  const seen = new Set<string>();
  let model: string | undefined;
  let sawUsage = false;

  for (let i = startIdx; i <= closeIdx; i++) {
    const entry = entries[i];
    if (!isAssistantEntry(entry)) continue;
    const msgField = (entry as JsonObj).message;
    const msg = msgField !== null && typeof msgField === 'object' ? (msgField as JsonObj) : null;
    if (msg === null) continue;
    const id = typeof msg.id === 'string' ? msg.id : undefined;
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    if (typeof msg.model === 'string') model = msg.model;
    const usage = msg.usage;
    if (usage === null || typeof usage !== 'object') continue;
    const u = usage as JsonObj;
    sawUsage = true;
    addInputTokens(totals, numberField(u, 'input_tokens'));
    addOutputTokens(totals, numberField(u, 'output_tokens'));
    addCacheReadTokens(totals, numberField(u, 'cache_read_input_tokens'));
    addCacheWriteTokens(totals, numberField(u, 'cache_creation_input_tokens'));
  }

  return sawUsage ? usageOf(totals, model) : undefined;
}

// ---------------------------------------------------------------------------
// ClaudeProvider
// ---------------------------------------------------------------------------

const claudeProvider: AgentProvider = {
  name: 'claude',
  supportsUnattended: true,
  supportsAllowedTools: true,
  permissionModes: 'any',
  inheritEnv: [
    'ANTHROPIC_*',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
  ],

  stopEventName: 'Stop',

  // Claude's input loop can take a pasted prompt and its Enter as one gulp
  // while startup work is still settling: no turn starts and the prompt sits
  // in the input box. Measured against 2.1.306 at 700 characters, sending the
  // moment spawn returned: 3 of 10 sends lost the Enter, none of 10 with this
  // pause.
  submitDelayMs: 750,

  // UserPromptSubmit fires when a submitted prompt starts a turn, so send can
  // prove the prompt landed (umbel#121). Registered in buildSettingsJson. It
  // fires at once even for a prompt queued onto a turn already running.
  turnStartEvent: 'turn-start',

  pendingInput: claudePendingInput,
  // The status line under the input box while a turn runs.
  busyMatch: /esc to interrupt/,
  optionDialog: /^\s*❯ \d+\. /m,

  // Claude Code prints "⏺ API Error: <status> ..." when a request fails
  // (jahala/umbel#67); it retries on its own, so only a still pane settles. A
  // provider that refuses the turn outright (out of credit: "⏺ API Error: 402
  // Insufficient Balance", seen on a DeepSeek-backed worker on 2026-10-22) fires
  // no Stop, only the idle notification, so `wait` also reads this line for its
  // `input` message (umbel#129). Anchored to the marker: a worker's own reply or
  // diff can carry the same words, but not behind the CLI's message marker on
  // its own line.
  errorMatch: [/^⏺\s*API Error:/m],

  // Matched on the HIGHLIGHTED line (❯) rather than the dialog's prose, because
  // the right keys depend on where the cursor actually sits. Claude Code 2.1.261
  // defaults the trust prompt to "No, exit", and a bare Enter there exits the
  // worker — verified against the real binary. The previous matcher assumed the
  // opposite default and pressed it. Anchoring to the cursor also makes wording
  // drift fail safe: nothing matches, so the worker parks on the dialog instead
  // of being killed by a keystroke aimed at the wrong line.
  startupDialogs: [
    { match: /❯\s*No, exit/, keys: ['Down', 'Enter'] },
    // Reachable when a retry lands after Down already moved the selection.
    { match: /❯\s*Yes, I trust this folder/, keys: ['Enter'] },
    // CLAUDE.md importing files outside the cwd. Here the default is also the
    // conservative answer, and the worker proceeds either way.
    { match: /❯\s*No, disable external imports/, keys: ['Enter'] },
  ],
  readyMatch: /Try |for shortcuts|│/,
  // With no credentials, 2.1.276 opens on its first-run setup (a theme picker)
  // and then its login menu; either means a person must run claude once here.
  signInMatch:
    /^\s*(?:Select login method:|Choose the text style that looks best with your terminal)\s*$/m,
  // Hitting the account's usage limit opens a dialog and waits there, firing the
  // same Notification as an input prompt, so a wait could not tell a quota from
  // a question. The binary (2.1.308) composes the line as `You've hit your
  // <limit> · resets <time>`; the limits are session, weekly, Opus, Sonnet,
  // Fable and usage credit. Each further ` · ` segment is a hint the binary
  // appends. `You've used <n>% of your <limit>` is a warning shown while the
  // worker keeps working (status reports it as quota), so it is not matched.
  // Whole-line, like signInMatch: a worker's own output can quote the words.
  limitMatch:
    /^\s*You've hit your (?:session|weekly|Opus|Sonnet|Fable|usage credit) limit(?: · [^·\n]*)*\s*$/m,

  buildLaunch(opts): ProviderLaunchSpec {
    const settingsJson = buildSettingsJson({
      hookScriptPath: opts.hookScriptPath,
      bindScriptPath: opts.bindScriptPath,
      notifyScriptPath: opts.notifyScriptPath,
      allowedTools: opts.allowedTools,
      permissionMode: opts.permissionMode,
      unattended: opts.unattended,
      statusLineScriptPath: opts.statusLineScriptPath,
      turnStartScriptPath: opts.turnStartScriptPath,
    });

    const args: string[] = ['--settings', settingsJson];
    if (opts.model !== undefined) {
      args.push('--model', opts.model);
    }

    return {
      bin: 'claude',
      args,
      env: {},
      files: [],
    };
  },

  // The interactive Claude TUI auths via subscription, or via
  // ANTHROPIC_AUTH_TOKEN for a custom Anthropic-compatible endpoint. An
  // ANTHROPIC_API_KEY the worker merely INHERITED then both contradicts that
  // token and trips Claude Code's "Detected a custom API key… use this key?"
  // prompt — wedging the worker. The two are mutually exclusive, so when a
  // custom AUTH_TOKEN is present we drop the API key.
  reconcileEnv(env: Record<string, string>): Record<string, string> {
    if (!env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY === undefined) return env;
    const reconciled = { ...env };
    delete reconciled.ANTHROPIC_API_KEY;
    return reconciled;
  },

  parseTranscript(content: string): string {
    return extractLastAssistantGroup(content);
  },

  turnEnded(content: string): boolean {
    return turnEndedIn(content);
  },

  extractUsage(content: string): Usage | undefined {
    return extractClaudeUsageFromContent(content);
  },

  requestInFlight(content: string): string | undefined {
    return requestInFlightIn(content);
  },

  extractActions(content: string): ActionManifest {
    return extractActionsFromContent(content);
  },

  extractTurns(content: string): Turn[] {
    return extractTurnsFromContent(content);
  },

  // <dir>/<session>.jsonl keeps its subagents at <dir>/<session>/subagents/
  // (verified on disk, Claude Code 2.1.x).
  subagentTranscriptDir(transcriptPath: string): string {
    return join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'), 'subagents');
  },
} as const;

export const ClaudeProvider: AgentProvider = claudeProvider;
