import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOST_UNREACHABLE_EXIT_CODE } from '../../../src/core/errors.ts';
import { SPAWN_EXIT_CODES } from '../../../src/core/spawn-refusals.ts';
import { WAIT_EXIT_CODES } from '../../../src/core/wait-reasons.ts';
import { parseWorkflow, topoSort } from '../../../src/core/workflow.ts';
import { helpForTopic } from '../../../src/faces/mcp-help.ts';
import { flagSpelling, P_HELP, VERB_HELP, type VerbHelp } from '../../../src/faces/verb-help.ts';

const ROOT = join(import.meta.dir, '../../..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

// docs/cli-reference.md is written by hand, and it is what a person or an agent reads
// before they write a script. These hold it to the tables the program runs on.

// A comment in an example opens with the mark of a heading.
const REFERENCE = read('docs/cli-reference.md').replace(/```[\s\S]*?```/g, (example) =>
  example.replace(/^#/gm, ' #'),
);

// A section, up to the next heading of its level or above.
function section(heading: string): string {
  const [marks = ''] = heading.split(' ');
  const start = REFERENCE.indexOf(`\n${heading}\n`);
  if (start === -1) return '';
  const rest = REFERENCE.slice(start + heading.length + 2);
  const end = rest.search(new RegExp(`^#{1,${marks.length}} `, 'm'));
  return end === -1 ? rest : rest.slice(0, end);
}

const PAGES: Array<[string, VerbHelp]> = [
  ...Object.entries(VERB_HELP).map(([verb, help]): [string, VerbHelp] => [`### ${verb}`, help]),
  ['### -p / --print (drop-in mode)', P_HELP],
];

describe('docs/cli-reference.md', () => {
  test.each(PAGES)('%s lists the flags umbel takes', (heading, help) => {
    const text = section(heading);
    expect(text).not.toBe('');
    const missing = help.flags.map(flagSpelling).filter((flag) => !text.includes(flag));
    // Said once for every verb, above them all.
    expect(missing.filter((flag) => flag !== '--name')).toEqual([]);
  });

  test('every exit code is in the table, with the wait reason it stands for', () => {
    const rows = section('## Exit codes')
      .split('\n')
      .filter((line) => line.startsWith('| '));
    const rowOf = (code: number): string =>
      rows.find((row) => row.startsWith(`| ${code} |`)) ?? `no row for ${code}`;
    for (const [reason, code] of Object.entries(WAIT_EXIT_CODES)) {
      if (code !== 0) expect(rowOf(code).toLowerCase()).toContain(reason);
    }
    for (const code of [...Object.values(SPAWN_EXIT_CODES), HOST_UNREACHABLE_EXIT_CODE]) {
      expect(rowOf(code)).toStartWith(`| ${code} |`);
    }
  });

  test('the page of wait gives each reason its code, and a death its exitCode', () => {
    const rows = section('### wait').split('\n');
    for (const [reason, code] of Object.entries(WAIT_EXIT_CODES)) {
      expect(rows.filter((row) => row.startsWith(`| ${reason} | ${code} |`))).toHaveLength(1);
    }
    expect(rows.find((row) => row.startsWith('| dead |'))).toContain('exitCode');
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|js|sh)$/.test(entry.name) ? [path] : [];
  });
}

// The environment table: one row per variable.
const documentedNames = (): string[] =>
  [...section('## Environment variables').matchAll(/^\| `(UMBEL_[A-Z0-9_]+)` \|/gm)].map(
    (match) => match[1] ?? '',
  );

// Every UMBEL_* name src reads, from an environment object or in a shell script.
function readNames(): string[] {
  const names = new Set<string>();
  for (const file of sourceFiles(join(ROOT, 'src'))) {
    const text = readFileSync(file, 'utf8');
    const reads = file.endsWith('.sh')
      ? /\$\{?(UMBEL_[A-Z0-9_]+)/g
      : /\benv\??\.(UMBEL_[A-Z0-9_]+)/g;
    for (const match of text.matchAll(reads)) {
      if (match[1] !== undefined) names.add(match[1]);
    }
  }
  return [...names].sort();
}

describe('docs/cli-reference.md environment table', () => {
  test('lists every UMBEL_* variable that src reads, and no other', () => {
    expect(documentedNames().sort()).toEqual(readNames());
  });
});

const yamlBlocks = (text: string): string[] =>
  [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');

describe('every documented workflow is one umbel runs', () => {
  test.each([
    ['docs/workflows.md', 4],
    ['README.md', 1],
  ])('%s', (file, atLeast) => {
    const blocks = yamlBlocks(read(file));
    expect(blocks.length).toBeGreaterThanOrEqual(atLeast);
    for (const block of blocks) expect(topoSort(parseWorkflow(block).steps)).not.toBeEmpty();
  });

  test('umbel_help workflow', () => {
    const blocks = yamlBlocks(helpForTopic('workflow'));
    expect(blocks).toHaveLength(1);
    for (const block of blocks) expect(topoSort(parseWorkflow(block).steps)).toHaveLength(2);
  });
});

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
    const rows = section('### spawn').split('\n');
    const modelRow = rows.find((line) => line.startsWith('| `--model MODEL`'));
    expect(modelRow).toContain('opencode models');
    expect(modelRow).toContain('exit 2');
  });

  test('the providers help topic states the model check', () => {
    expect(opencodeHelpBlock()).toContain('opencode models');
    expect(opencodeHelpBlock()).toContain('exit 2');
  });
});
