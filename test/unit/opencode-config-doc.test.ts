import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { helpForTopic } from '../../src/faces/mcp-help.ts';

const root = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const opencodeHelpBlock = (): string => {
  const text = helpForTopic('providers');
  const start = text.indexOf('OpenCode (`provider: opencode`)');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = text.indexOf('\n\n', start);
  return text.slice(start, end === -1 ? undefined : end);
};

describe('opencode config contract is documented', () => {
  test('the reference and the help say umbel leaves opencode.jsonc alone', () => {
    const says = /never reads or writes [^.]*`?opencode\.jsonc/;
    expect(read('docs/cli-reference.md')).toMatch(says);
    expect(opencodeHelpBlock()).toMatch(says);
  });

  test('docs/cli-reference.md spawn --model row states the opencode models check and exit 2', () => {
    const doc = read('docs/cli-reference.md');
    const start = doc.indexOf('\n### spawn\n');
    expect(start).toBeGreaterThanOrEqual(0);
    const spawnSection = doc.slice(start, doc.indexOf('\n### ', start + 1));
    const modelRow = spawnSection.split('\n').find((line) => line.startsWith('| `--model MODEL`'));
    expect(modelRow).toBeDefined();
    expect(modelRow).toContain('opencode models');
    expect(modelRow).toContain('exit 2');
  });

  test('the providers help topic states the model check', () => {
    expect(opencodeHelpBlock()).toContain('opencode models');
    expect(opencodeHelpBlock()).toContain('exit 2');
  });
});
