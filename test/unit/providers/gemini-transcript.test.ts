import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GeminiProvider } from '../../../src/core/providers/gemini.ts';

// ---------------------------------------------------------------------------
// gemini's session file. The recordings are the real CLI, 0.46.0, driven by a
// local server that played the model, because this account cannot sign in
// (umbel#149). One turn read, wrote, edited and ran, with a command and a read
// that failed; the other was refused by the API.
// ---------------------------------------------------------------------------

const recorded = (name: string): string =>
  readFileSync(join(import.meta.dir, '../../fixtures/gemini', name), 'utf8');
const TOOLS = recorded('0.46.0-tools.jsonl');
const REFUSED = recorded('0.46.0-refused.jsonl');

type Message = { id: string; type: string; content: unknown; [key: string]: unknown };
const jsonl = (...records: object[]): string =>
  records.map((r) => `${JSON.stringify(r)}\n`).join('');
const prompt = (id: string, text: string): Message => ({ id, type: 'user', content: [{ text }] });
const reply = (id: string, content: unknown, extra: object = {}): Message => ({
  id,
  type: 'gemini',
  content,
  ...extra,
});
const TWO_TURNS = jsonl(prompt('p1', 'one'), reply('r1', 'first'), prompt('p2', 'two'));

describe('a recorded turn that used tools', () => {
  test('the answer is the last text, not what the model said on the way', () => {
    expect(GeminiProvider.parseTranscript(TOOLS)).toBe('All done.');
    expect(GeminiProvider.extractTurns(TOOLS)).toEqual([{ index: 0, text: 'All done.' }]);
    expect(GeminiProvider.turnEnded?.(TOOLS)).toBe(true);
    expect(GeminiProvider.turnFailure?.(TOOLS)).toBeUndefined();
  });

  test('actions list each tool once, with its file or command, and what failed', () => {
    expect(GeminiProvider.extractActions(TOOLS)).toEqual({
      toolsUsed: { read_file: 2, write_file: 1, replace: 1, run_shell_command: 2 },
      filesRead: ['a.txt'],
      filesEdited: ['/work/a.txt'],
      filesWritten: ['/work/b.txt'],
      bashCommands: ['echo hello', 'ls no-such-file'],
      errors: [
        'ls no-such-file exited 1: ls: no-such-file: No such file or directory',
        'File not found: /work/missing.txt',
      ],
      finalMessage: 'All done.',
      turnCount: 1,
    });
  });

  // Seven API calls of 100 tokens in, 30 of them cached, and 20 out.
  test('usage adds up its API calls, the cached part apart', () => {
    expect(GeminiProvider.extractUsage?.(TOOLS)).toEqual({
      inputTokens: 490,
      outputTokens: 140,
      cacheReadTokens: 210,
      model: 'gemini-3.1-pro-preview',
    });
  });
});

describe('a recorded turn the API refused', () => {
  test('is over, failed with the sentence inside the JSON, and has no answer', () => {
    expect(GeminiProvider.turnEnded?.(REFUSED)).toBe(true);
    expect(GeminiProvider.turnFailure?.(REFUSED)).toEqual({
      message: 'You exceeded your current quota, please check your plan and billing details.',
    });
    expect(GeminiProvider.parseTranscript(REFUSED)).toBe('');
  });

  test('is history once another prompt has been sent', () => {
    expect(GeminiProvider.turnFailure?.(REFUSED + jsonl(prompt('p', 'again')))).toBeUndefined();
  });

  test('an error that is no JSON is given as it stands', () => {
    const error = { id: 'e', type: 'error', content: '[API Error: fetch failed]' };
    expect(GeminiProvider.turnFailure?.(jsonl(prompt('p', 'q'), error))?.message).toBe(
      'fetch failed',
    );
  });
});

describe('where a turn stands', () => {
  test('a prompt without a reply has no answer, whatever came before it', () => {
    expect(GeminiProvider.turnEnded?.(TWO_TURNS)).toBe(false);
    expect(GeminiProvider.parseTranscript(TWO_TURNS)).toBe('');
    expect(GeminiProvider.extractTurns(TWO_TURNS)).toEqual([{ index: 0, text: 'first' }]);
  });

  test('a reply that called a tool is not the end', () => {
    const calling = reply('r2', 'looking', { toolCalls: [{ name: 'read_file' }] });
    expect(GeminiProvider.turnEnded?.(TWO_TURNS + jsonl(calling))).toBe(false);
  });

  test('the tail of a file that starts inside a turn still gives its answer', () => {
    expect(GeminiProvider.parseTranscript(jsonl(reply('r', 'the end')))).toBe('the end');
  });

  test('is total over an empty and a foreign file, and holds no read', () => {
    for (const content of ['', 'not json\n', '{"type":"gemini"}\n{"$set":4}\n[]\n']) {
      expect(GeminiProvider.parseTranscript(content)).toBe('');
      expect(GeminiProvider.extractTurns(content)).toEqual([]);
      expect(GeminiProvider.extractUsage?.(content)).toBeUndefined();
      expect(GeminiProvider.turnEnded?.(content)).toBe(true);
    }
  });
});

describe('a session gemini has rewritten', () => {
  test('a rewind drops the message it names and all after it', () => {
    const rewound = TWO_TURNS + jsonl(reply('r2', 'second'), { $rewindTo: 'p2' });
    expect(GeminiProvider.parseTranscript(rewound)).toBe('first');
  });

  test('a rewritten history replaces the messages, whose content is then a list', () => {
    const history = [prompt('p1', 'one'), reply('r1', [{ text: 'par' }, { text: 'ts' }])];
    const rewritten = TWO_TURNS + jsonl({ $set: { messages: history } });
    expect(GeminiProvider.extractTurns(rewritten)).toEqual([{ index: 0, text: 'parts' }]);
  });
});
