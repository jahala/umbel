import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeProvider } from '../../../src/core/providers/claude.ts';

const refused = readFileSync(
  join(import.meta.dir, '../../fixtures/error/claude-2.1.358-signed-out.jsonl'),
  'utf8',
);
const prompt = '{"type":"user","message":{"role":"user","content":"go"}}\n';
const bookkeeping = '{"type":"api-request-route","credential":"none"}\n';
const signIn = (transcript: string) => ClaudeProvider.signInRefusal?.(transcript);

describe('claude: a turn refused for want of a sign-in', () => {
  test('is read from the entry claude wrote, with its words and its time', () => {
    expect(signIn(prompt + refused + bookkeeping)).toEqual({
      message: 'Not logged in · Please run /login',
      at: Date.parse('2026-12-26T14:59:00.131Z'),
    });
  });

  test('is history once a later prompt has gone in', () => {
    expect(signIn(prompt + refused + prompt)).toBeUndefined();
  });

  test('is not a turn refused for another reason, nor an answer with the same words', () => {
    const entry = JSON.parse(refused);
    const line = (change: object) => `${JSON.stringify({ ...entry, ...change })}\n`;
    expect(signIn(prompt + line({ error: 'rate_limit' }))).toBeUndefined();
    expect(signIn(prompt + line({ isApiErrorMessage: undefined }))).toBeUndefined();
  });

  test('is absent from a transcript with no turn, or none that can be read', () => {
    expect(signIn('')).toBeUndefined();
    expect(signIn('not json\n')).toBeUndefined();
  });
});
