import { beforeAll, describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { MAIN, umbel } from '../support/cli.ts';
import { FAKE, fakeEnv, namedInEnv } from '../support/fakes.ts';

// Linux takes at most 128 KB in one argument, and anyone on a machine can read
// another process's arguments. So `send` takes a prompt on stdin, and a prompt
// goes to a host that way and no other.

const at = bench('describe');
const HERE = 'here';
const THERE = 'there';

let argsLog = '';
let env: Record<string, string> = {};

beforeAll(async () => {
  argsLog = join(at.root, 'args.log');
  const hostState = join(at.root, 'host');
  env = { ...at.env, UMBEL_CLAUDE_BIN: FAKE.claude };
  // A host whose command writes down the arguments each call came with.
  const hostCommand = join(at.root, 'host-umbel');
  await writeFile(
    hostCommand,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argsLog}'\nUMBEL_STATE='${hostState}' exec bun run '${MAIN}' "$@"\n`,
    { mode: 0o755 },
  );
  expect((await umbel(['host', 'add', 'h', '--command', hostCommand], env)).code).toBe(0);

  // A host takes a variable by its name, and each worker has its own hook.
  for (const [name, state, flags] of [
    [HERE, at.state, []],
    [THERE, hostState, ['--host', 'h']],
  ] as const) {
    const caller = { ...env, ...fakeEnv('claude', { root: at.root, state }) };
    const args = ['spawn', name, '--cwd', at.cwd, ...flags, ...namedInEnv(caller)];
    expect(await umbel(args, caller)).toMatchObject({ code: 0, stderr: '' });
  }
});

const answerOf = async (name: string): Promise<string> => {
  expect((await umbel(['wait', name, '--timeout', '30s'], env)).code).toBe(0);
  return (await umbel(['read', name], env)).stdout;
};

describe('umbel send with the prompt on stdin', () => {
  test('a dash in the place of the prompt reads it from there', async () => {
    const sent = await umbel(['send', HERE, '-'], env, { stdin: 'said on stdin\n' });

    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
    expect(await answerOf(HERE)).toContain('Response to: said on stdin');
  });

  test('an empty stdin is a usage error, and nothing is typed', async () => {
    const sent = await umbel(['send', HERE, '-'], env, { stdin: '' });

    expect(sent.code).toBe(2);
    expect(sent.stderr).toContain('stdin');
  });

  test('a prompt to a host is never one of its arguments', async () => {
    const sent = await umbel(['send', THERE, 'a private word'], env);

    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
    expect(await answerOf(THERE)).toContain('Response to: a private word');
    const args = await readFile(argsLog, 'utf8');
    expect(args).toContain(`send ${THERE}`);
    expect(args).not.toContain('a private word');
  });
});
