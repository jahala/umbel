import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Every codex worker shares one CODEX_HOME, and codex 0.154.0 brings its
// database there up to date as it starts. Of two that start together on a new
// home, or after an update, one finds the other halfway and exits with status 1.
// The text is what the real one printed on 25 December 2026.

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FAKE_CODEX = join(import.meta.dir, '../fixtures/fake-codex.sh');
const RACE = join(import.meta.dir, '../fixtures/startup/codex-0.154.0-migration-race.txt');
const RUN_ID = randomBytes(4).toString('hex');

const ROOTS: string[] = [];
const CREATED: { name: string; env: Record<string, string> }[] = [];

async function runCli(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn(['bun', 'run', MAIN, ...args], {
    stdin: 'ignore',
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

afterEach(async () => {
  await Promise.all(CREATED.splice(0).map((w) => runCli(['kill', w.name], w.env)));
  await Promise.all(ROOTS.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function spawnFailing(times: number, errorText: string) {
  const root = await mkdtemp(join(tmpdir(), 'umbel-codex-race-'));
  ROOTS.push(root);
  const userCodex = join(root, 'user-codex');
  await mkdir(userCodex);
  const errorFile = join(root, 'error.txt');
  await writeFile(errorFile, errorText);
  const name = `cr${RUN_ID}${times}`;
  const state = join(root, 'state');
  const env = {
    UMBEL_STATE: state,
    HOME: join(root, 'home'),
    CODEX_HOME: userCodex,
    UMBEL_CLAUDE_BIN: FAKE_CODEX,
  };
  CREATED.push({ name, env });
  const spawned = await runCli(
    [
      ...['spawn', '--name', name, '--cwd', root, '--provider', 'codex', '--unattended'],
      ...['--env', `FAKE_CODEX_START_ERROR=${errorFile}`],
      ...['--env', `FAKE_CODEX_START_FAILS=${times}`],
      ...['--env', 'FAKE_CODEX_STARTUP=0154'],
    ],
    env,
  );
  const starts = await readFile(join(state, 'codex-home/starts'), 'utf8');
  return { name, env, spawned, starts: starts.split('\n').length - 1 };
}

describe('umbel spawn when codex loses the race for its own database', () => {
  test('starts it again, and the worker answers', async () => {
    const w = await spawnFailing(1, await readFile(RACE, 'utf8'));

    expect(w.spawned.stderr).toBe('');
    expect(w.spawned.code).toBe(0);
    expect(w.starts).toBe(2);

    const sent = await runCli(['send', w.name, '--prompt', 'hello'], w.env);
    expect(sent.code).toBe(0);
    expect((await runCli(['wait', w.name, '--timeout', '30s'], w.env)).code).toBe(0);
    expect((await runCli(['read', w.name], w.env)).stdout).toContain('Response to: hello');
  }, 60_000);

  test('gives up when it never starts, says what codex printed, and leaves nothing', async () => {
    const w = await spawnFailing(100, await readFile(RACE, 'utf8'));

    expect(w.spawned.code).not.toBe(0);
    expect(w.spawned.stderr).toContain('duplicate column name: thread_id');
    expect(w.starts).toBe(5);
    expect((await runCli(['status', '--json'], w.env)).stdout).not.toContain(w.name);
  }, 60_000);

  test('does not start it again for any other failure', async () => {
    const w = await spawnFailing(1, "error: unexpected argument '--nope' found\n");

    expect(w.spawned.code).not.toBe(0);
    expect(w.spawned.stderr).toContain("unexpected argument '--nope'");
    expect(w.starts).toBe(1);
  }, 60_000);
});
