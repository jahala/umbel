import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgyProvider } from '../../src/core/providers/agy.ts';
import { CodexProvider } from '../../src/core/providers/codex.ts';
import { OpenCodeProvider } from '../../src/core/providers/opencode.ts';
import type { AgentProvider, TurnFailure } from '../../src/core/providers/types.ts';

// ---------------------------------------------------------------------------
// turnFailure: did the provider refuse the worker's newest turn, and why?
//
// The codex rollouts were recorded from 0.154.0 on 2026-12-24: one account at its
// usage limit, one model the account cannot use. codex ends such a turn with a
// task_complete that carries an `error`, and fires no Stop hook.
// ---------------------------------------------------------------------------

const fixture = (path: string): string =>
  readFileSync(join(import.meta.dir, '../fixtures', path), 'utf8');

function failure(provider: AgentProvider, content: string): TurnFailure | undefined {
  if (provider.turnFailure === undefined) throw new Error(`${provider.name} has no turnFailure`);
  return provider.turnFailure(content);
}

const LIMIT = fixture('error/codex-0.154-limit-rollout.jsonl');
const MODEL = fixture('error/codex-0.154-model-rollout.jsonl');
const event = (payload: object): string =>
  `${JSON.stringify({ timestamp: '2026-12-24T21:00:00.000Z', type: 'event_msg', payload })}\n`;
const STARTED = event({ type: 'task_started' });
const ANSWERED = event({ type: 'task_complete', last_agent_message: 'done' });

describe('CodexProvider.turnFailure', () => {
  test("a usage limit is codex's own line, reset time included, at the time it was written", () => {
    expect(failure(CodexProvider, LIMIT)).toEqual({
      message:
        "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit " +
        'https://chatgpt.com/codex/settings/usage to purchase more credits or try again at ' +
        'Dec 25th, 2026 12:37 AM.',
      at: Date.parse('2026-12-24T20:51:39.630Z'),
    });
  });

  test("an API error's JSON is reduced to the sentence inside it", () => {
    expect(failure(CodexProvider, MODEL)?.message).toBe(
      "The 'no-such-model-x' model is not supported when using Codex with a ChatGPT account.",
    );
  });

  test('a turn that answered did not fail', () => {
    expect(failure(CodexProvider, STARTED + ANSWERED)).toBeUndefined();
  });

  test('a failure is history once another turn has started, answered or not', () => {
    expect(failure(CodexProvider, LIMIT + STARTED)).toBeUndefined();
    expect(failure(CodexProvider, LIMIT + STARTED + ANSWERED)).toBeUndefined();
  });

  test("an error without a message names codex's code for it", () => {
    const bare = STARTED + event({ type: 'task_complete', error: { codex_error_info: 'other' } });
    expect(failure(CodexProvider, bare)?.message).toBe('codex ended the turn with an error: other');
  });

  test('is total over an empty and a foreign transcript', () => {
    expect(failure(CodexProvider, '')).toBeUndefined();
    expect(failure(CodexProvider, 'not json\n{"type":"event_msg"}\n')).toBeUndefined();
  });
});

describe('CodexProvider.parseTranscript, after a turn that failed', () => {
  test("an earlier answer is not handed back as the failed turn's own", () => {
    const answered = STARTED + ANSWERED;
    expect(CodexProvider.parseTranscript(answered)).toBe('done');
    expect(CodexProvider.parseTranscript(answered + LIMIT)).toBe('');
  });
});

describe('AgyProvider.turnFailure', () => {
  test('a result with status ERROR is a failed turn', () => {
    expect(failure(AgyProvider, fixture('agy/1.2.10-error.jsonl'))).toEqual({
      message: 'stream input message is missing the "event" field',
    });
  });

  test('a turn that answered did not fail', () => {
    expect(failure(AgyProvider, fixture('agy/1.2.10-two-turns.jsonl'))).toBeUndefined();
  });
});

describe('OpenCodeProvider.turnFailure', () => {
  // Recorded from 1.18.18 against an endpoint that answered 402.
  const REFUSED = fixture('opencode/1.18.18-refused-export.json');

  test('a reply that holds an error is a failed turn, and the turn is over', () => {
    expect(failure(OpenCodeProvider, REFUSED)).toEqual({ message: 'Insufficient balance' });
    expect(OpenCodeProvider.turnEnded?.(REFUSED)).toBe(true);
  });

  test('a person who interrupts the turn is no failure of the provider', () => {
    const aborted = REFUSED.replace('"APIError"', '"MessageAbortedError"');
    expect(failure(OpenCodeProvider, aborted)).toBeUndefined();
  });

  test('a turn that answered did not fail, nor did one that cannot be read', () => {
    expect(failure(OpenCodeProvider, fixture('opencode/1.18.18-tool-export.json'))).toBeUndefined();
    expect(failure(OpenCodeProvider, 'not json')).toBeUndefined();
  });
});
