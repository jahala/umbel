import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact, redactJson, redactScreen } from '../../src/core/redact.ts';
import { PLANTED_SECRET } from '../support/secret.ts';

// umbel's side of the redaction contract, jahala/plotplot contracts/redaction.md.
// The table is a verbatim copy, pinned in test/fixtures/contracts/pins.json.
interface Row {
  id: string;
  in: string;
  out: string;
  count: number;
}

const decode = (base64: string): string => Buffer.from(base64, 'base64').toString('utf8');
const rows = readFileSync(
  join(import.meta.dir, '../fixtures/contracts/redaction-cases.jsonl'),
  'utf8',
)
  .split('\n')
  .filter((line) => line !== '')
  .map((line) => JSON.parse(line) as Row);
const spansIn = (text: string): number => text.split('[REDACTED]').length - 1;

describe('redact: the contract table', () => {
  test('is the whole table', () => {
    expect(rows).toHaveLength(38);
  });

  // The row's id is all a failure prints of it.
  test.each(rows.map((row) => [row.id, row] as const))('%s', (_id, row) => {
    const text = decode(row.in);
    const out = redact(text);
    expect(out === decode(row.out)).toBe(true);
    expect(spansIn(out) - spansIn(text)).toBe(row.count);
  });
});

describe('redact: what only looks like a secret stays', () => {
  test.each([
    'if token == expected_value { return }',
    'Token: rotate it every week',
    'see sk-learn-the-basics-of-the-library-first',
    '"integrity": "sha512-Zm9vYmFyQmF6UXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6QUJDREVGR0g="',
    'PASSWORD_MIN_LENGTH=12',
    'export TOKEN=$OTHER_TOKEN',
  ])('%s', (text) => {
    expect(redact(text)).toBe(text);
  });
});

describe('redact: size', () => {
  // Each is the worst input for one pattern. A quadratic one would take minutes.
  test.each([
    ['dots', 'a.'],
    ['letters', 'a'],
    ['spaces after a password', 'password= '],
    ['key headers', '-----BEGIN PRIVATE '],
    ['jdbc', 'jdbc:x:'],
    ['quotes', '"a":"\\'],
  ])('a megabyte of %s ends', (_name, unit) => {
    const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
    expect(redact(text).length).toBeGreaterThan(0);
  });
});

describe('redactJson', () => {
  test('changes strings at any depth, and nothing else', () => {
    const value = {
      tool: 'Bash',
      n: 3,
      none: null,
      input: {
        command: `curl -H "x-api-key: ${PLANTED_SECRET}" https://api.test`,
        list: ['ok', PLANTED_SECRET],
      },
    };
    expect(redactJson(value)).toEqual({
      tool: 'Bash',
      n: 3,
      none: null,
      input: {
        command: 'curl -H "x-api-key: [REDACTED]" https://api.test',
        list: ['ok', '[REDACTED]'],
      },
    });
  });

  test('goes by the name of a field when its value has no shape', () => {
    expect(redactJson({ db_password: 'hunter2', user: 'sam', token: '$TOKEN' })).toEqual({
      db_password: '[REDACTED]',
      user: 'sam',
      token: '$TOKEN',
    });
  });

  test('a value that ends at an escaped quote leaves the JSON whole', () => {
    const value = { command: 'echo "TOKEN=abc123"' };
    expect(redactJson(value)).toEqual({ command: 'echo "TOKEN=[REDACTED]"' });
  });
});

describe('redactScreen: a secret the screen broke across lines', () => {
  const rule = '─'.repeat(80);
  const broken = (width: number, left: string, right: string): string => {
    const text = `KEY ${PLANTED_SECRET}`;
    const lines = text.match(new RegExp(`.{1,${width}}`, 'g')) ?? [];
    return [rule, ...lines.map((line) => `${left}${line}${right}`), 'after'].join('\n');
  };

  test.each([
    ['at the width of the pane', broken(80, '', '')],
    ['inside a margin', broken(75, '  ', '')],
    ['inside a box', broken(76, '│ ', ' │')],
  ])('%s', (_name, screen) => {
    const out = redactScreen(screen);
    expect(PLANTED_SECRET.match(/.{12}/g)?.some((piece) => out.includes(piece))).toBe(false);
    expect(out).toContain('after');
  });

  test('a screen without one is untouched', () => {
    const screen = [rule, `${'word '.repeat(15)}words`, 'and the next line', '  ❯ 1. Yes', ''].join(
      '\n',
    );
    expect(redactScreen(screen)).toBe(screen);
  });
});
