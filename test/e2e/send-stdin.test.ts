import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Linux takes at most 128 KB in one argument, and anyone on a machine can read
// another process's arguments. So `send` takes a prompt on stdin, and a prompt
// goes to a host that way and no other.

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FAKE_CLAUDE = join(import.meta.dir, '../fixtures/fake-claude.sh');
const RUN_ID = randomBytes(4).toString('hex');
const HERE = `sl${RUN_ID}`;
const THERE = `sr${RUN_ID}`;

let root = '';
let argsLog = '';
let env: Record<string, string> = {};

async function runCli(args: string[], input = '') {
  const proc = Bun.spawn(['bun', 'run', MAIN, ...args], {
    stdin: new TextEncoder().encode(input),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'umbel-send-stdin-'));
  argsLog = join(root, 'args.log');
  const hostState = join(root, 'host');
  const cwd = join(root, 'cwd');
  await Promise.all([mkdir(hostState), mkdir(cwd)]);
  env = {
    UMBEL_STATE: join(root, 'local'),
    HOME: join(root, 'home'),
    UMBEL_CLAUDE_BIN: FAKE_CLAUDE,
    FAKE_CLAUDE_JSONL_DIR: join(root, 'home/.claude/projects/work'),
  };
  // A host whose command writes down the arguments each call came with.
  const hostCommand = join(root, 'host-umbel');
  await writeFile(
    hostCommand,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argsLog}'\nUMBEL_STATE='${hostState}' exec bun run '${MAIN}' "$@"\n`,
    { mode: 0o755 },
  );
  expect((await runCli(['host', 'add', 'h', '--command', hostCommand])).code).toBe(0);

  // A host takes a variable by its name, so the hook's path is set per worker.
  const spawnWorker = async (name: string, state: string, flags: string[]) => {
    env = { ...env, FAKE_CLAUDE_HOOK: join(state, 'hooks/stop.sh') };
    const passed = ['--env', 'FAKE_CLAUDE_HOOK', '--env', 'FAKE_CLAUDE_JSONL_DIR'];
    const spawned = await runCli(['spawn', '--name', name, '--cwd', cwd, ...flags, ...passed]);
    expect(spawned.stderr).toBe('');
  };
  await spawnWorker(HERE, join(root, 'local'), []);
  await spawnWorker(THERE, hostState, ['--host', 'h']);
}, 60_000);

afterAll(async () => {
  await runCli(['kill', HERE]);
  await runCli(['kill', THERE]);
  await rm(root, { recursive: true, force: true });
}, 60_000);

const answerOf = async (name: string): Promise<string> => {
  expect((await runCli(['wait', name, '--timeout', '30s'])).code).toBe(0);
  return (await runCli(['read', name])).stdout;
};

describe('umbel send with the prompt on stdin', () => {
  test('a dash in the place of the prompt reads it from there', async () => {
    const sent = await runCli(['send', HERE, '-'], 'said on stdin\n');

    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
    expect(await answerOf(HERE)).toContain('Response to: said on stdin');
  }, 60_000);

  test('an empty stdin is a usage error, and nothing is typed', async () => {
    const sent = await runCli(['send', HERE, '-'], '');

    expect(sent.code).toBe(2);
    expect(sent.stderr).toContain('stdin');
  }, 60_000);

  test('a prompt to a host is never one of its arguments', async () => {
    const sent = await runCli(['send', THERE, 'a private word']);

    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
    expect(await answerOf(THERE)).toContain('Response to: a private word');
    const args = await readFile(argsLog, 'utf8');
    expect(args).toContain(`send ${THERE}`);
    expect(args).not.toContain('private');
  }, 60_000);
});
