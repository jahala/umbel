import {
  isObject,
  type Json,
  jsonLines,
  newestLines,
  num,
  obj,
  objects,
  parseObject,
  str,
} from '../json.ts';
import { type ActionTally, actionTally } from './action-tally.ts';
import type { TranscriptReader, Turn, TurnFailure, Usage } from './types.ts';
import { sumUsage } from './usage.ts';

// Codex's rollout: JSONL of { type, payload }. Codex documents the format as
// unstable, and 0.154.0 did change it (umbel#97), so each fact is read from its
// newest shape first and from the older one when that is missing.

const eventIn = (line: Json): Json => (line.type === 'event_msg' ? obj(line.payload) : {});

// The assistant text an event carries, or undefined when it carries none:
//   0.154.0  { type: 'task_complete', last_agent_message }
//   0.154.0  { type: 'item_completed', item: { type: 'AgentMessage', content: [{ text }] } }
//   older    { type: 'agent_message', message }
// last_agent_message can be null while another record holds the text.
function agentText(event: Json): string | undefined {
  if (event.type === 'task_complete') return str(event.last_agent_message);
  if (event.type === 'agent_message') return str(event.message);
  const item = obj(event.item);
  if (event.type !== 'item_completed' || item.type !== 'AgentMessage') return undefined;
  if (!Array.isArray(item.content)) return undefined;
  return objects(item.content)
    .map((part) => str(part.text) ?? '')
    .join('');
}

// ---------------------------------------------------------------------------
// Actions
//
// 0.154.0 records tool activity twice. event_msg/item_completed is the
// normalized copy (CommandExecution, FileChange, McpToolCall); response_item
// holds the model-facing calls, which is all that 0.133 and before recorded,
// with event_msg/patch_apply_end. The normalized copy wins when there is one, so
// a call is never counted twice. A script-level failure (a patch that does not
// verify, a thrown script) writes no item at all, so its output is read either
// way.
// ---------------------------------------------------------------------------

const isFailure = (event: Json): boolean => event.type === 'task_complete' && isObject(event.error);

// An API error arrives as its JSON body, with the sentence for a person inside.
function failureText(error: Json): string {
  const message = str(error.message) ?? '';
  const inner = str(obj(parseObject(message)?.error).message);
  const code = str(error.codex_error_info) ?? 'no reason given';
  return (
    (inner ?? message).replace(/\s+/g, ' ').trim() || `codex ended the turn with an error: ${code}`
  );
}

const firstLine = (text: unknown): string =>
  (str(text) ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '') ?? '';

const printed = (record: Json): string => firstLine(record.stderr) || firstLine(record.stdout);

// ["/bin/zsh","-lc","bun test"] → "bun test": the shell wrapper is not what the
// model chose to run.
function commandText(command: unknown): string | undefined {
  if (!Array.isArray(command)) return str(command);
  const parts = command.filter((part) => typeof part === 'string');
  const wrapped = parts.length >= 3 && parts[1]?.startsWith('-') === true;
  return (wrapped ? parts.slice(2) : parts).join(' ');
}

function recordChanges(changes: unknown, tally: ActionTally): void {
  for (const [path, value] of Object.entries(obj(changes))) {
    const change = obj(value);
    if (change.type === 'add') {
      tally.wrote(path);
      continue;
    }
    tally.edited(path);
    if (change.type === 'update') tally.wrote(str(change.move_path));
  }
}

function recordItem(item: Json, tally: ActionTally): boolean {
  const failed = item.status === 'failed';
  switch (item.type) {
    case 'CommandExecution': {
      const exit = num(item.exit_code);
      tally.count('exec_command');
      tally.ran(commandText(item.command));
      if (failed || (exit ?? 0) !== 0) {
        tally.failed(
          printed(item) || (exit !== undefined ? `exit code ${exit}` : 'command failed'),
        );
      }
      return true;
    }
    case 'FileChange':
      tally.count('apply_patch');
      recordChanges(item.changes, tally);
      if (failed) tally.failed(printed(item) || 'file change failed');
      return true;
    case 'McpToolCall': {
      const name = [str(item.server), str(item.tool)].filter(Boolean).join('/') || 'mcp';
      const message = str(obj(item.error).message) ?? '';
      tally.count(name);
      if (failed || message !== '') tally.failed(firstLine(message) || `${name} failed`);
      return true;
    }
    default:
      return false;
  }
}

// apply_patch's model-facing input names its targets in the patch header.
function recordPatch(input: string, tally: ActionTally): void {
  for (const line of input.split('\n')) {
    const [, verb, path] =
      /^\s*\*\*\* (Add File|Update File|Delete File|Move to):(.*)$/.exec(line) ?? [];
    if (verb === 'Add File' || verb === 'Move to') tally.wrote(path?.trim());
    else tally.edited(path?.trim());
  }
}

const outputText = (output: unknown): string =>
  str(output) ??
  objects(output)
    .map((part) => str(part.text) ?? '')
    .join('');

function recordOlderCall(call: Json, tally: ActionTally): void {
  const name = str(call.name);
  if (call.type === 'function_call' && name !== undefined) {
    tally.count(name);
    if (name === 'exec_command') {
      tally.ran(str(parseObject(str(call.arguments) ?? '')?.cmd));
    }
  } else if (call.type === 'custom_tool_call' && name !== undefined) {
    tally.count(name);
    if (name === 'apply_patch') recordPatch(str(call.input) ?? '', tally);
  } else if (call.type === 'function_call_output') {
    const text = outputText(call.output);
    const exit = /(?:Process exited with code|Exit code:) (\d+)/.exec(text)?.[1];
    if (exit === undefined || exit === '0') return;
    // What the command printed is below the "Output:" header.
    const body = text.slice(text.indexOf('\nOutput:\n') + 1).replace(/^Output:\n/, '');
    tally.failed(firstLine(body) || `exit code ${exit}`);
  }
}

const SCRIPT_FAILURE = /^(Script failed\b|Script error:|apply_patch verification failed)/;

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

// Codex counts cached input inside input_tokens, while claude and opencode do
// not. The clamp covers counts taken from different API calls.
function usageIn(usage: Json): Usage {
  const input = num(usage.input_tokens);
  const cacheReadTokens = num(usage.cached_input_tokens);
  const cacheWriteTokens = num(usage.cache_write_input_tokens);
  return {
    inputTokens: input && Math.max(0, input - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0)),
    outputTokens: num(usage.output_tokens),
    cacheReadTokens,
    cacheWriteTokens,
  };
}

export const codexTranscript: TranscriptReader = {
  parseTranscript(content) {
    let failed = false;
    for (const line of newestLines(content)) {
      const event = eventIn(line);
      const text = agentText(event);
      if (text !== undefined) return text;
      // A turn that failed may hold no text. What came before it answered an
      // earlier prompt.
      failed ||= isFailure(event);
      if (failed && event.type === 'task_started') return '';
    }
    return '';
  },

  // codex fires no Stop hook for a turn that failed, so this record is the only
  // sign that it is over.
  turnFailure(content): TurnFailure | undefined {
    for (const line of newestLines(content)) {
      const event = eventIn(line);
      if (event.type === 'task_started' || event.type === 'turn_aborted') return undefined;
      if (event.type !== 'task_complete') continue;
      if (!isFailure(event)) return undefined;
      const at = Date.parse(str(line.timestamp) ?? '');
      return { message: failureText(obj(event.error)), at: Number.isNaN(at) ? undefined : at };
    }
    return undefined;
  },

  // A rollout brackets each turn with task_started and task_complete, or
  // turn_aborted when it is cut short. One without the markers cannot prove a
  // turn open, so it never holds a read.
  turnEnded(content) {
    for (const line of newestLines(content)) {
      const { type } = eventIn(line);
      if (type === 'task_started') return false;
      if (type === 'task_complete' || type === 'turn_aborted') return true;
    }
    return true;
  },

  // A turn ends at each task_complete. Its text is that record's own, else the
  // newest agent text before it.
  extractTurns(content) {
    const turns: Turn[] = [];
    let latest = '';
    for (const event of jsonLines(content).map(eventIn)) {
      latest = agentText(event) ?? latest;
      if (event.type !== 'task_complete') continue;
      turns.push({ index: turns.length, text: latest });
      latest = '';
    }
    return turns;
  },

  extractActions(content) {
    const normalized = actionTally();
    const older = actionTally();
    const scriptErrors: string[] = [];
    let sawItem = false;
    let turnCount = 0;

    for (const line of jsonLines(content)) {
      const event = eventIn(line);
      if (event.type === 'task_complete') turnCount++;
      if (event.type === 'item_completed' && recordItem(obj(event.item), normalized)) {
        sawItem = true;
      }
      if (event.type === 'patch_apply_end') {
        recordChanges(event.changes, older);
        if (event.success === false) older.failed(printed(event) || 'patch failed');
      }
      if (line.type !== 'response_item') continue;
      const call = obj(line.payload);
      if (call.type === 'custom_tool_call_output') {
        const text = outputText(call.output);
        if (SCRIPT_FAILURE.test(text)) scriptErrors.push(firstLine(text));
      } else {
        recordOlderCall(call, older);
      }
    }

    const tally = sawItem ? normalized : older;
    for (const error of scriptErrors) tally.failed(error);
    return tally.manifest(codexTranscript.parseTranscript(content), turnCount);
  },

  // token_usage_record.turn_token_usage is the turn's share so far, so the
  // newest one in the turn is the whole turn. Older rollouts have token_count
  // instead, one per API call, and their sum is the same total. An open newest
  // turn is ignored.
  extractUsage(content) {
    let model: string | undefined;
    let calls: Usage[] | undefined; // of the open turn; undefined between turns
    let record: Usage | undefined;
    let completed: Usage | undefined;

    for (const line of jsonLines(content)) {
      if (line.type === 'turn_context') model = str(obj(line.payload).model) ?? model;
      if (line.type === 'token_usage_record') {
        const usage = obj(line.payload).turn_token_usage;
        if (isObject(usage)) record = usageIn(usage);
      }

      const event = eventIn(line);
      if (event.type === 'task_started') {
        calls = [];
        record = undefined;
      } else if (event.type === 'token_count') {
        const usage = obj(event.info).last_token_usage;
        if (isObject(usage)) calls?.push(usageIn(usage));
      } else if (event.type === 'task_complete' || event.type === 'turn_aborted') {
        if (calls !== undefined) {
          completed = sumUsage(record !== undefined ? [record] : calls, model) ?? completed;
        }
        calls = undefined;
        record = undefined;
      }
    }
    return completed;
  },
};
