import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paneState } from '../../src/adapters/tmux.ts';

// umbel#205: spawn starts the worker, then watches it for up to 30 s. One that was
// killed in between left a worker running that no list showed, and only someone
// who still knew its name could end it. SIGKILL stands for every way to go, since
// no program can catch it.

const MAIN = join(import.meta.dir, '../../src/main.ts');
const name = `cut${randomBytes(4).toString('hex')}`;

let root = '';
let env: Record<string, string> = {};

function umbel(...args: string[]) {
  return Bun.spawn(['bun', 'run', MAIN, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
}

async function run(...args: string[]) {
  const proc = umbel(...args);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'umbel-interrupted-'));
  // A CLI that never shows its ready screen, so spawn is still watching.
  const bin = join(root, 'never-ready.sh');
  await writeFile(bin, '#!/bin/sh\nwhile read -r _; do :; done\n');
  await chmod(bin, 0o755);
  env = { UMBEL_STATE: join(root, 'state'), UMBEL_CLAUDE_BIN: bin };

  const spawn = umbel('spawn', '--name', name, '--cwd', root);
  while (!(await paneState(name, env)).exists) {
    expect(spawn.exitCode).toBeNull();
    await Bun.sleep(50);
  }
  spawn.kill('SIGKILL');
  await spawn.exited;
}, 30_000);

afterEach(async () => {
  await run('kill', name);
  await rm(root, { recursive: true, force: true });
}, 30_000);

test('the worker of an interrupted spawn is listed, as one that is still starting', async () => {
  const listed = JSON.parse((await run('ls', '--json')).stdout);
  expect(listed).toMatchObject([{ name, alive: true, state: 'starting', cwd: root }]);

  const named = await run('status', name);
  expect(named.code).toBe(0);
  expect(named.stdout).toContain('starting');
}, 30_000);

test('it takes no prompt, since nobody saw its CLI come up', async () => {
  const sent = await run('send', name, 'hello');
  expect(sent.code).toBe(2);
  expect(sent.stderr).toContain('not finished starting');
}, 30_000);

test('kill finds it by selector, and leaves no claim on the name', async () => {
  const killed = await run('kill', '--prefix', name);
  expect(killed.stdout).toContain(`killed ${name}`);
  expect((await paneState(name, env)).exists).toBe(false);
  expect(await readdir(join(root, 'state/spawning'))).toEqual([]);
}, 30_000);
