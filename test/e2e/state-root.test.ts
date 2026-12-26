import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';

// The name of the tmux server comes from the state root, so two spellings of one
// folder were two servers: a live worker read as dead, and a prune took its record.

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FAKE_CLAUDE = join(import.meta.dir, '../fixtures/fake-claude.sh');
const name = `root${randomBytes(4).toString('hex')}`;

let root = '';
let state = '';

async function umbel(stateRoot: string, args: string[], extra: Record<string, string> = {}) {
  const proc = Bun.spawn(['bun', 'run', MAIN, ...args], {
    cwd: root,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    // The server named after the state root, as people have it, in a folder of
    // this test's own.
    env: {
      ...process.env,
      UMBEL_TMUX_SOCKET: '',
      TMUX_TMPDIR: join(root, 'tmux'),
      UMBEL_STATE: stateRoot,
      UMBEL_CLAUDE_BIN: FAKE_CLAUDE,
      FAKE_CLAUDE_JSONL_DIR: join(root, 'projects'),
      ...extra,
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

beforeEach(async () => {
  // Short, since a socket's path has a limit of about 100 characters.
  root = await realpath(await mkdtemp(join('/tmp', 'umbel-root-')));
  state = join(root, 'state');
  await mkdir(join(root, 'tmux'), { mode: 0o700 });
});

afterEach(async () => {
  await umbel(state, ['kill', name]);
  await rm(root, { recursive: true, force: true });
}, 30_000);

test('one state folder is one set of workers, however its path is written', async () => {
  await symlink(root, join(root, 'link'));
  // Through a link to a folder that does not exist yet.
  const spawned = await umbel(join(root, 'link', 'state'), [
    'spawn',
    '--name',
    name,
    '--cwd',
    root,
    '--env',
    'FAKE_CLAUDE_JSONL_DIR',
  ]);
  expect(spawned.stderr).toBe('');

  for (const spelling of [state, `${state}/`, 'state', join(root, 'link', 'state')]) {
    const listed = await umbel(spelling, ['ls', '--json']);
    expect({ spelling, entries: JSON.parse(listed.stdout) }).toMatchObject({
      spelling,
      entries: [{ name, alive: true }],
    });
  }
}, 60_000);

test('a server that refuses umbel is an error, never a worker that has gone', async () => {
  await umbel(state, ['spawn', '--name', name, '--cwd', root, '--env', 'FAKE_CLAUDE_JSONL_DIR']);
  const sockets = join(root, 'tmux', `tmux-${process.getuid?.()}`);
  await chmod(sockets, 0o000);
  try {
    const status = await umbel(state, ['status', name, '--json']);
    expect(status.code).toBe(1);
    expect(status.stderr).toContain('TmuxError');
    const pruned = await umbel(state, ['prune', name]);
    expect(pruned.code).toBe(1);
  } finally {
    await chmod(sockets, 0o700);
  }
  const listed = await umbel(state, ['ls', '--json']);
  expect(JSON.parse(listed.stdout)).toMatchObject([{ name, alive: true }]);
}, 60_000);
