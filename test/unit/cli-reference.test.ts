import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOST_UNREACHABLE_EXIT_CODE } from '../../src/core/errors.ts';
import { SPAWN_EXIT_CODES } from '../../src/core/spawn-refusals.ts';
import { WAIT_EXIT_CODES } from '../../src/core/wait-reasons.ts';
import { flagSpelling, P_HELP, VERB_HELP, type VerbHelp } from '../../src/faces/verb-help.ts';

// docs/cli-reference.md is written by hand, and it is what a person or an agent reads
// before they write a script. These hold it to the tables the program runs on.

// A comment in an example opens with the mark of a heading.
const REFERENCE = readFileSync(
  join(import.meta.dir, '../../docs/cli-reference.md'),
  'utf8',
).replace(/```[\s\S]*?```/g, (example) => example.replace(/^#/gm, ' #'));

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
});
