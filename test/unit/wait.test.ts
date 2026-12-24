import { describe, expect, test } from 'bun:test';
import {
  deadlineOf,
  mapPaths,
  metBy,
  readsOf,
  type WaitCondition,
  WaitConditionSchema,
  type WaitFacts,
} from '../../src/core/wait.ts';

function facts(over: Partial<WaitFacts> = {}): WaitFacts {
  return { stopped: false, existing: new Set(), pane: '', elapsedMs: 0, ...over };
}

describe('metBy', () => {
  test('stop holds once the worker has stopped', () => {
    expect(metBy('stop', facts())).toBeUndefined();
    expect(metBy('stop', facts({ stopped: true }))).toBe('stop');
  });

  test('file holds once that file exists', () => {
    const existing = new Set(['/tmp/done']);
    expect(metBy({ file: '/tmp/done' }, facts())).toBeUndefined();
    expect(metBy({ file: '/tmp/done' }, facts({ existing }))).toBe('file');
    expect(metBy({ file: '/tmp/other' }, facts({ existing }))).toBeUndefined();
  });

  test('pattern holds once the pane shows it', () => {
    expect(metBy({ pattern: 'DONE' }, facts({ pane: 'still working...' }))).toBeUndefined();
    expect(metBy({ pattern: 'DONE' }, facts({ pane: 'Task DONE! Great.' }))).toBe('pattern');
  });

  test('timeout holds from the moment it is reached', () => {
    expect(metBy({ timeout: 5000 }, facts({ elapsedMs: 4999 }))).toBeUndefined();
    expect(metBy({ timeout: 5000 }, facts({ elapsedMs: 5000 }))).toBe('timeout');
  });

  test('all holds when every one of them does', () => {
    const both: WaitCondition = { all: [{ file: '/tmp/a' }, { file: '/tmp/b' }] };
    expect(metBy(both, facts({ existing: new Set(['/tmp/a']) }))).toBeUndefined();
    expect(metBy(both, facts({ existing: new Set(['/tmp/a', '/tmp/b']) }))).toBe('file');
  });

  test('any holds when one of them does, and names that one', () => {
    const either: WaitCondition = { any: ['stop', { file: '/tmp/b' }] };
    expect(metBy(either, facts())).toBeUndefined();
    expect(metBy(either, facts({ existing: new Set(['/tmp/b']) }))).toBe('file');
  });

  test('a timeout is named only when nothing else held at the same look', () => {
    const any: WaitCondition = { any: [{ timeout: 10 }, 'stop'] };
    expect(metBy(any, facts({ elapsedMs: 10 }))).toBe('timeout');
    expect(metBy(any, facts({ elapsedMs: 10, stopped: true }))).toBe('stop');
    const all: WaitCondition = { all: [{ timeout: 10 }, 'stop'] };
    expect(metBy(all, facts({ elapsedMs: 10, stopped: true }))).toBe('stop');
  });
});

describe('readsOf', () => {
  test('names every file in the condition, and whether the pane is read', () => {
    expect(readsOf('stop')).toEqual({ files: [], pane: false });
    expect(readsOf({ any: [{ file: '/a' }, { all: [{ file: '/b' }, { pattern: 'x' }] }] })).toEqual(
      { files: ['/a', '/b'], pane: true },
    );
  });
});

describe('deadlineOf', () => {
  test('a timeout, alone or in any, is a deadline: the soonest one', () => {
    expect(deadlineOf({ timeout: 5000 })).toBe(5000);
    expect(deadlineOf({ any: ['stop', { timeout: 900 }, { timeout: 400 }] })).toBe(400);
  });

  test('a timeout inside all is not one: the rest must hold too', () => {
    expect(deadlineOf({ all: ['stop', { timeout: 900 }] })).toBeUndefined();
    expect(deadlineOf('stop')).toBeUndefined();
  });
});

describe('mapPaths', () => {
  test('rewrites every path and nothing else', () => {
    const condition: WaitCondition = {
      any: ['stop', { file: 'a' }, { all: [{ file: 'b' }, { pattern: 'c' }] }, { timeout: 1 }],
    };
    expect(mapPaths(condition, (path) => `/base/${path}`)).toEqual({
      any: [
        'stop',
        { file: '/base/a' },
        { all: [{ file: '/base/b' }, { pattern: 'c' }] },
        { timeout: 1 },
      ],
    });
  });
});

describe('WaitConditionSchema', () => {
  test('takes a nested condition, with a timeout written as a duration', () => {
    expect(
      WaitConditionSchema.parse({ any: ['stop', { all: [{ file: 'x' }, { timeout: '10m' }] }] }),
    ).toEqual({ any: ['stop', { all: [{ file: 'x' }, { timeout: 600_000 }] }] });
  });

  test.each([
    ['another word', 'done', 'a wait condition is stop, {file: PATH}'],
    ['a pattern that is no regular expression', { pattern: '(' }, 'not a valid regular expression'],
    ['a timeout that is no duration', { timeout: 'soon' }, "Invalid duration 'soon'"],
    ['two conditions in one', { file: 'x', pattern: 'y' }, '"pattern"'],
    ['an empty list', { any: [] }, 'at least 1'],
  ])('refuses %s, and says why', (_, condition, why) => {
    const parsed = WaitConditionSchema.safeParse(condition);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toContain(why);
  });
});
