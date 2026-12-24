import { type Json, jsonLines, newestLines, num, obj, objects, parseObject, str } from '../json.ts';
import { actionTally } from './action-tally.ts';
import type { TranscriptReader, TurnFailure } from './types.ts';
import { sumUsage } from './usage.ts';

// gemini's session file, JSONL. A line with an `id` is a message, and a later one
// with the same id replaces it: a reply is written when its text is complete, and
// again once its tools have run. `$set` updates the session, sometimes the whole
// list of messages, and `$rewindTo` drops a message and all after it. Recorded
// from 0.46.0 in test/fixtures/gemini/, and read the way its own loader does.

const MESSAGE_TYPES: ReadonlySet<unknown> = new Set(['user', 'gemini', 'error']);

function messagesIn(content: string): readonly Json[] {
  let messages = new Map<string, Json>();
  const put = (message: Json): void => {
    const id = str(message.id);
    if (id !== undefined && MESSAGE_TYPES.has(message.type)) messages.set(id, message);
  };
  for (const line of jsonLines(content)) {
    const rewindTo = str(line.$rewindTo);
    const { messages: replaced } = obj(line.$set);
    if (rewindTo !== undefined) {
      const ids = [...messages.keys()];
      const at = ids.indexOf(rewindTo);
      messages = new Map([...messages].slice(0, Math.max(0, at)));
    } else if (Array.isArray(replaced)) {
      messages = new Map();
      objects(replaced).forEach(put);
    } else {
      put(line);
    }
  }
  return [...messages.values()];
}

const isReply = (message: Json): boolean => message.type === 'gemini';

// A reply's text is a string, or a list of parts once gemini has rewritten its
// history.
const textOf = (message: Json): string =>
  str(message.content) ??
  objects(message.content)
    .map((part) => str(part.text) ?? '')
    .join('');

// What a tool answered is recorded as a user message too, and has no text.
const isPrompt = (message: Json): boolean => message.type === 'user' && textOf(message) !== '';

// The messages after each prompt, one list per turn. The first list holds what
// comes before any prompt: the end of a turn, when only the file's tail was read.
function turnsIn(messages: readonly Json[]): Json[][] {
  const turns: Json[][] = [[]];
  for (const message of messages) {
    if (isPrompt(message)) turns.push([]);
    else turns.at(-1)?.push(message);
  }
  return turns;
}

const answerOf = (turn: readonly Json[]): string =>
  turn
    .filter(isReply)
    .map(textOf)
    .findLast((text) => text !== '') ?? '';

const answersIn = (messages: readonly Json[]): string[] =>
  turnsIn(messages)
    .map(answerOf)
    .filter((answer) => answer !== '');

const TOOL_EFFECTS = {
  read_file: ['read', 'file_path'],
  replace: ['edited', 'file_path'],
  write_file: ['wrote', 'file_path'],
  run_shell_command: ['ran', 'command'],
} as const;

const responseOf = (call: Json): Json =>
  obj(obj(objects(call.result).at(0)?.functionResponse).response);

// A command that exits non-zero is a `success` to gemini, with the code in a line
// of its output.
function shellFailure(call: Json): string | undefined {
  const output = str(responseOf(call).output) ?? '';
  const exit = /^Exit Code: (\d+)$/m.exec(output)?.[1];
  if (exit === undefined || exit === '0') return undefined;
  const printed = /^Output: (.+)$/m.exec(output)?.[1];
  const command = str(obj(call.args).command) ?? 'command';
  return `${command} exited ${exit}${printed === undefined ? '' : `: ${printed}`}`;
}

// "[API Error: {"error":{"message":"…"}}]", or the sentence without the JSON.
function failureText(message: Json): string {
  const said = textOf(message).replace(/^\[API Error: ([\s\S]*)\]$/, '$1');
  const inner = str(obj(parseObject(said)?.error).message);
  return (inner ?? said).replace(/\s+/g, ' ').trim() || 'gemini ended the turn with an error';
}

export const geminiTranscript: TranscriptReader = {
  parseTranscript(content) {
    return answerOf(turnsIn(messagesIn(content)).at(-1) ?? []);
  },

  // A reply that called tools is followed by another, and a prompt is owed one.
  turnEnded(content) {
    for (const line of newestLines(content)) {
      if (line.type === 'error') return true;
      if (line.type === 'gemini') return objects(line.toolCalls).length === 0;
      if (line.type === 'user') return false;
    }
    return true;
  },

  turnFailure(content): TurnFailure | undefined {
    const newest = messagesIn(content).at(-1);
    return newest?.type === 'error' ? { message: failureText(newest) } : undefined;
  },

  extractTurns(content) {
    return answersIn(messagesIn(content)).map((text, index) => ({ index, text }));
  },

  extractActions(content) {
    const messages = messagesIn(content);
    const tally = actionTally(TOOL_EFFECTS);
    for (const call of messages.filter(isReply).flatMap((reply) => objects(reply.toolCalls))) {
      const name = str(call.name);
      if (name === undefined) continue;
      if (call.status === 'success') {
        tally.call(name, obj(call.args));
        if (name === 'run_shell_command') tally.failed(shellFailure(call));
      } else {
        // It touched nothing, so it is counted and no more.
        tally.count(name);
        tally.failed(str(responseOf(call).error) ?? `${name}: ${str(call.status) ?? 'failed'}`);
      }
    }
    return tally.manifest(geminiTranscript.parseTranscript(content), answersIn(messages).length);
  },

  // One count per API call. gemini's `input` includes what came from its cache, and
  // its `output` leaves out the thinking it also bills.
  extractUsage(content) {
    const turn = turnsIn(messagesIn(content)).findLast((messages) => messages.some(isReply)) ?? [];
    const replies = turn.filter(isReply);
    return sumUsage(
      replies.map((reply) => {
        const tokens = obj(reply.tokens);
        const input = num(tokens.input);
        const output = num(tokens.output);
        const cacheReadTokens = num(tokens.cached);
        return {
          inputTokens: input && Math.max(0, input - (cacheReadTokens ?? 0)),
          outputTokens: output && output + (num(tokens.thoughts) ?? 0),
          cacheReadTokens,
        };
      }),
      replies.map((reply) => str(reply.model)).findLast((model) => model !== undefined),
    );
  },
};
