import { describe, expect, test } from 'bun:test';
import { jsonLines, newestLines, num, obj, objects, str } from '../../src/core/json.ts';

const TEXTS = {
  'empty text': ['', []],
  'one line, no newline': ['{"n":1}', [1]],
  'a trailing newline': ['{"n":1}\n{"n":2}\n', [1, 2]],
  'blank lines and a leading newline': ['\n{"n":1}\n\n\n{"n":2}\n\n', [1, 2]],
  'a half-written last line': ['{"n":1}\n{"n":2}\n{"n":', [1, 2]],
  'lines that hold no object': ['{"n":1}\n[1]\nnull\n"x"\nnot json\n{"n":2}', [1, 2]],
} as const;

describe('JSONL', () => {
  test.each(Object.entries(TEXTS))('%s reads the same from either end', (_, [text, numbers]) => {
    expect(jsonLines(text).map((line) => line.n)).toEqual([...numbers]);
    expect([...newestLines(text)].map((line) => line.n)).toEqual([...numbers].reverse());
  });
});

describe('a value of the wrong shape reads as absent', () => {
  test.each([null, undefined, 'text', 3, true, ['x']])('%p', (value) => {
    expect(obj(value)).toEqual({});
    expect(objects({ 0: value })).toEqual([]);
  });

  test('objects keeps the objects of a mixed array', () => {
    expect(objects([null, { a: 1 }, 'x', [2], { b: 2 }])).toEqual([{ a: 1 }, { b: 2 }]);
  });

  test('str and num take only their own type, and num no NaN', () => {
    expect([str('x'), str(1), num(1), num('1'), num(Number.NaN)]).toEqual([
      'x',
      undefined,
      1,
      undefined,
      undefined,
    ]);
  });
});
