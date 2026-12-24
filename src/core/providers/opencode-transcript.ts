import { isObject, type Json, num, obj, objects, parseObject, str } from '../json.ts';
import { actionTally } from './action-tally.ts';
import type { TranscriptReader, TurnFailure } from './types.ts';
import { sumUsage } from './usage.ts';

// `opencode export <session>`: one JSON object whose `messages` each hold
// `info` (role, tokens, finish) and `parts`. opencode writes one assistant
// message per step, so a step that only calls a tool carries no text. Recorded
// from 1.18.18 in test/fixtures/opencode/.

const messagesIn = (content: string): readonly Json[] => objects(parseObject(content)?.messages);

const roleOf = (message: Json): unknown => obj(message.info).role;

const isAssistant = (message: Json): boolean => roleOf(message) === 'assistant';

const textOf = (message: Json): string =>
  objects(message.parts)
    .filter((part) => part.type === 'text')
    .map((part) => str(part.text) ?? '')
    .join('');

// The messages after the last prompt. Text before it belongs to the previous
// turn, and handing it back would pass an old answer off as the new one.
function currentTurn(messages: readonly Json[]): readonly Json[] {
  const prompt = messages.findLastIndex((message) => roleOf(message) === 'user');
  return messages.slice(prompt + 1).filter(isAssistant);
}

const answersIn = (messages: readonly Json[]): string[] =>
  messages
    .filter(isAssistant)
    .map(textOf)
    .filter((text) => text !== '');

const TOOL_EFFECTS = {
  read: ['read', 'filePath'],
  edit: ['edited', 'filePath'],
  write: ['wrote', 'filePath'],
  bash: ['ran', 'command'],
} as const;

// A failed tool has its message in state.error. A shell command that exits
// non-zero stays 'completed' and records the code in metadata.exit.
function failureOf(tool: string, state: Json): string | undefined {
  if (state.status === 'error') return str(state.error);
  const exit = num(obj(state.metadata).exit) ?? 0;
  if (tool !== 'bash' || exit === 0) return undefined;
  const output = str(state.output)?.split('\n')[0] ?? '';
  const command = str(obj(state.input).command) ?? 'command';
  return `${command} exited ${exit}${output !== '' ? `: ${output}` : ''}`;
}

const isRunning = (part: Json): boolean => {
  const status = obj(part.state).status;
  return part.type === 'tool' && (status === 'pending' || status === 'running');
};

// A reply its provider refused keeps the error in place of an answer. An abort is
// a person's doing.
function replyFailure(info: Json): TurnFailure | undefined {
  if (!isObject(info.error) || info.error.name === 'MessageAbortedError') return undefined;
  const message = str(obj(info.error.data).message) ?? '';
  return { message: message.trim() || `opencode ended the turn with ${info.error.name}` };
}

export const opencodeTranscript: TranscriptReader = {
  parseTranscript(content) {
    return answersIn(currentTurn(messagesIn(content))).at(-1) ?? '';
  },

  // The plugin's stop comes from session.status idle, and opencode also goes
  // idle when a turn ends with an empty answer, so a stop alone does not
  // promise a final message (umbel#167).
  turnEnded(content) {
    const messages = parseObject(content)?.messages;
    if (!Array.isArray(messages)) return true;
    if (messages.length === 0) return false;

    const last = obj(messages.at(-1));
    const info = obj(last.info);
    // A prompt after the last answer means a new turn is owed a reply.
    if (info.role === 'user') return false;
    if (info.role !== 'assistant' || !isObject(info.time)) return true;
    if (num(obj(info.time).completed) === undefined) return false;
    if (replyFailure(info) !== undefined) return true;
    // 'tool-calls' means the run loop continues with another step.
    if (typeof info.finish !== 'string' || info.finish === 'tool-calls') return false;
    if (!Array.isArray(last.parts)) return true;
    return !objects(last.parts).some(isRunning) && textOf(last).trim() !== '';
  },

  turnFailure(content) {
    return replyFailure(obj(currentTurn(messagesIn(content)).at(-1)?.info));
  },

  // One Turn per assistant message that carries text.
  extractTurns(content) {
    return answersIn(messagesIn(content)).map((text, index) => ({ index, text }));
  },

  extractActions(content) {
    const messages = messagesIn(content);
    const tally = actionTally(TOOL_EFFECTS);
    for (const part of messages.filter(isAssistant).flatMap((m) => objects(m.parts))) {
      if (part.type !== 'tool' || typeof part.tool !== 'string') continue;
      const state = obj(part.state);
      tally.call(part.tool, obj(state.input));
      tally.failed(failureOf(part.tool, state));
    }
    return tally.manifest(opencodeTranscript.parseTranscript(content), answersIn(messages).length);
  },

  // One record per API call. `input` leaves the cache out already.
  extractUsage(content) {
    const infos = currentTurn(messagesIn(content)).map((message) => obj(message.info));
    return sumUsage(
      infos.map((info) => {
        const tokens = obj(info.tokens);
        const cache = obj(tokens.cache);
        return {
          inputTokens: num(tokens.input),
          outputTokens: num(tokens.output),
          cacheReadTokens: num(cache.read),
          cacheWriteTokens: num(cache.write),
        };
      }),
      infos.map((info) => str(info.modelID)).findLast((id) => id !== undefined),
    );
  },
};
