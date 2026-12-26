import { basename, dirname, join } from 'node:path';
import { type Json, jsonLines, newestLines, num, obj, objects, str, timeOf } from '../json.ts';
import { actionTally } from './action-tally.ts';
import type { TranscriptReader, Usage } from './types.ts';
import { sumUsage } from './usage.ts';

// Claude Code's transcript: JSONL, one entry per content block. An entry names
// its role in one of three places, by version: `message.role`, `role`, or
// `type`, where a prompt may be 'human'.

type Role = 'assistant' | 'user';

function hasRole(entry: Json, role: Role): boolean {
  // Claude Code 2.1.306 records each request it sends: api-request, and
  // api-request-blob entries that copy the request's messages, role and all. A
  // copy is not a message: read as a prompt, one split a turn and dropped its
  // first answer's usage (umbel#78).
  if (str(entry.type)?.startsWith('api-request')) return false;
  return (
    obj(entry.message).role === role ||
    entry.role === role ||
    entry.type === role ||
    (role === 'user' && entry.type === 'human')
  );
}

const isAssistant = (entry: Json): boolean => hasRole(entry, 'assistant');

function contentOf(entry: Json): unknown {
  return obj(entry.message).content ?? entry.content;
}

const blocksOf = (entry: Json): readonly Json[] => objects(contentOf(entry));

const stopReasonOf = (entry: Json): string | undefined =>
  str(obj(entry.message).stop_reason) ?? str(entry.stop_reason);

function textIn(content: unknown): string {
  if (typeof content === 'string') return content;
  return objects(content)
    .filter((block) => block.type === 'text')
    .map((block) => str(block.text) ?? '')
    .join('');
}

const textOf = (entry: Json): string => textIn(contentOf(entry));

// Content that is neither a string nor blocks: a shape this reader cannot judge.
function isUnreadable(entry: Json): boolean {
  return typeof contentOf(entry) !== 'string' && blocksOf(entry).length === 0;
}

// Claude copies the whole message's stop_reason onto each of its entries, so a
// flushed thinking block of the final message already reads end_turn. What
// closes a turn is text, from a message that did not stop for a tool.
function isClosingText(entry: Json): boolean {
  const lastBlock = blocksOf(entry).at(-1);
  const stop = stopReasonOf(entry);
  return (
    (lastBlock === undefined || lastBlock.type === 'text') &&
    stop !== undefined &&
    stop !== 'tool_use'
  );
}

// A user entry carrying a tool result continues the turn; one without begins a
// new one.
const isPrompt = (entry: Json): boolean =>
  hasRole(entry, 'user') && !blocksOf(entry).some((block) => block.type === 'tool_result');

// The text of each message that ended a turn. Claude writes a message's thinking
// and its text as entries of their own, each with the message's id and stop
// reason, so the entries of one message are one turn.
function turnAnswersIn(entries: readonly Json[]): string[] {
  const answers = new Map<unknown, string>();
  for (const entry of entries) {
    if (!isAssistant(entry) || stopReasonOf(entry) !== 'end_turn') continue;
    const message = str(obj(entry.message).id) ?? entry;
    answers.set(message, (answers.get(message) ?? '') + textOf(entry));
  }
  return [...answers.values()];
}

function usageIn(message: Json): Usage {
  const usage = obj(message.usage);
  return {
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens),
    cacheReadTokens: num(usage.cache_read_input_tokens),
    cacheWriteTokens: num(usage.cache_creation_input_tokens),
  };
}

const TOOL_EFFECTS = {
  Read: ['read', 'file_path'],
  Edit: ['edited', 'file_path'],
  MultiEdit: ['edited', 'file_path'],
  Write: ['wrote', 'file_path'],
  Bash: ['ran', 'command'],
} as const;

export const claudeTranscript: TranscriptReader = {
  // The text of the last run of assistant entries. Claude appends bookkeeping
  // entries (system, last-prompt, ai-title) after it.
  parseTranscript(content) {
    const run: string[] = [];
    for (const entry of newestLines(content)) {
      if (isAssistant(entry)) run.unshift(textOf(entry));
      else if (run.length > 0) break;
    }
    return run.join('');
  },

  // Between a turn's closing text and the next prompt claude writes only
  // bookkeeping, so a user entry found first means a reply is still owed, even
  // when the newest closing text on disk is the previous turn's.
  turnEnded(content) {
    for (const entry of newestLines(content)) {
      if (hasRole(entry, 'user')) return false;
      if (isAssistant(entry)) return isUnreadable(entry) || isClosingText(entry);
    }
    return false;
  },

  // 2.1.358 writes the refusal as an assistant entry of its own making.
  signInRefusal(content) {
    for (const entry of newestLines(content)) {
      if (hasRole(entry, 'user')) return undefined;
      if (!isAssistant(entry)) continue;
      if (entry.isApiErrorMessage !== true || entry.error !== 'authentication_failed') {
        return undefined;
      }
      return { message: textOf(entry), at: timeOf(entry.timestamp) };
    }
    return undefined;
  },

  // Claude writes an api-request entry as it sends a request, and the answer as
  // following assistant entries, so the newest entry that is either one decides
  // (umbel#117, verified on 2.1.306). Subagent transcripts carry no api-request
  // entries, so a subagent's own request is invisible here.
  requestInFlight(content) {
    for (const entry of newestLines(content)) {
      if (entry.type === 'assistant') return undefined;
      if (entry.type === 'api-request') return str(entry.timestamp);
    }
    return undefined;
  },

  // The newest completed turn: its prompt up to its closing text. Every entry of
  // a message carries the whole message's usage, so each message counts once.
  extractUsage(content) {
    const entries = jsonLines(content);
    const close = entries.findLastIndex(
      (entry) => isAssistant(entry) && !isUnreadable(entry) && isClosingText(entry),
    );
    if (close === -1) return undefined;
    const prompt = entries.slice(0, close).findLastIndex(isPrompt);

    const seen = new Set<string>();
    const messages = entries
      .slice(Math.max(prompt, 0), close + 1)
      .filter(isAssistant)
      .map((entry) => obj(entry.message))
      .filter((message) => {
        const id = str(message.id);
        if (id === undefined) return true;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    const model = messages.map((message) => str(message.model)).findLast((id) => id !== undefined);
    return sumUsage(messages.map(usageIn), model);
  },

  extractActions(content) {
    const entries = jsonLines(content);
    const tally = actionTally(TOOL_EFFECTS);
    for (const block of entries.flatMap(blocksOf)) {
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        tally.call(block.name, obj(block.input));
      } else if (block.type === 'tool_result' && block.is_error === true) {
        tally.failed(textIn(block.content));
      }
    }
    return tally.manifest(claudeTranscript.parseTranscript(content), turnAnswersIn(entries).length);
  },

  extractTurns(content) {
    return turnAnswersIn(jsonLines(content)).map((text, index) => ({ index, text }));
  },

  // <dir>/<session>.jsonl keeps its subagents at <dir>/<session>/subagents/
  // (verified on disk, Claude Code 2.1.x).
  subagentTranscriptDir(transcriptPath) {
    return join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'), 'subagents');
  },
};
