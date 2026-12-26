import { describe, expect, test } from 'bun:test';
import { UmbelUsageError } from '../../src/core/errors.ts';
import { diff } from '../../src/operations/views/diff.ts';
import { bench } from '../support/bench.ts';
import { hookedTranscript, recordedSession } from '../support/session.ts';

const at = bench();

const entry = (role: 'user' | 'assistant', text: string, extra: object = {}): string =>
  JSON.stringify({ type: role, message: { role, content: [{ type: 'text', text }], ...extra } });

// The diff of a worker that gave these answers, one a turn.
async function diffOf(answers: string[], range: { from?: number; to?: number } = {}) {
  await recordedSession('worker', at.env);
  const lines = answers.flatMap((text) => [
    entry('user', 'q'),
    entry('assistant', text, { stop_reason: 'end_turn' }),
  ]);
  await hookedTranscript('worker', at.env, lines.join('\n'));
  return await diff({ name: 'worker', env: at.env, ...range });
}

describe('diff operation', () => {
  test('returns "(no transcript yet)" when no hook has named one', async () => {
    await recordedSession('worker', at.env);
    expect(await diff({ name: 'worker', env: at.env })).toBe('(no transcript yet)');
  });

  test('returns "(no completed turns yet)" when transcript is empty', async () => {
    expect(await diffOf([])).toBe('(no completed turns yet)');
  });

  test('returns "(only one turn so far)" when one turn and no indices', async () => {
    expect(await diffOf(['hello'])).toBe('(only one turn so far — nothing to diff against)');
  });

  test('default (no indices, 2 turns) → diffs latest vs previous', async () => {
    const out = await diffOf(['line one\nline two\nline three', 'line one\nLINE TWO\nline three']);
    expect(out).toContain('--- a/turn 0');
    expect(out).toContain('+++ b/turn 1');
    expect(out).toContain('-line two');
    expect(out).toContain('+LINE TWO');
  });

  test('explicit from/to indices', async () => {
    const out = await diffOf(['turn-a', 'turn-b', 'turn-c'], { from: 0, to: 2 });
    expect(out).toContain('--- a/turn 0');
    expect(out).toContain('+++ b/turn 2');
    expect(out).toContain('-turn-a');
    expect(out).toContain('+turn-c');
  });

  test('negative from index counts from end', async () => {
    // from: -2 → index 2 (t2); to default → index 3 (t3)
    const out = await diffOf(['t0', 't1', 't2', 't3'], { from: -2 });
    expect(out).toContain('--- a/turn 2');
    expect(out).toContain('+++ b/turn 3');
    expect(out).toContain('-t2');
    expect(out).toContain('+t3');
  });

  test('identical turns → "(no changes between …)" message', async () => {
    const out = await diffOf(['same text', 'same text']);
    expect(out).toBe('(no changes between turn 0 and turn 1)');
  });

  test('out-of-range `to` throws UmbelUsageError', async () => {
    await expect(diffOf(['a', 'b'], { to: 5 })).rejects.toBeInstanceOf(UmbelUsageError);
  });

  test('out-of-range negative `from` throws UmbelUsageError', async () => {
    await expect(diffOf(['a', 'b'], { from: -10 })).rejects.toBeInstanceOf(UmbelUsageError);
  });
});
