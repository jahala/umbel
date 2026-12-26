import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { type Run, umbel } from '../support/cli.ts';
import { FAKE } from '../support/fakes.ts';

// The name of the tmux server comes from the state root, so two spellings of one
// folder were two servers: a live worker read as dead, and a prune took its record.

const name = 'rooted';

let root = '';
let state = '';

// umbel on the server named after the state root, as people have it, in a folder
// of this test's own.
const on = (stateRoot: string, args: string[]): Promise<Run> =>
  umbel(
    args,
    {
      UMBEL_TMUX_SOCKET: '',
      TMUX_TMPDIR: join(root, 'tmux'),
      UMBEL_STATE: stateRoot,
      UMBEL_CLAUDE_BIN: FAKE.claude,
      FAKE_CLAUDE_JSONL_DIR: join(root, 'transcripts'),
    },
    { cwd: root },
  );
beforeEach(async () => {
  // Short, since a socket's path has a limit of about 100 characters.
  root = await realpath(await mkdtemp(join('/tmp', 'umbel-root-')));
  state = join(root, 'state');
  await mkdir(join(root, 'tmux'), { mode: 0o700 });
});

afterEach(async () => {
  await on(state, ['kill', name]);
  await rm(root, { recursive: true, force: true });
});

test('one state folder is one set of workers, however its path is written', async () => {
  await symlink(root, join(root, 'link'));
  // Through a link to a folder that does not exist yet.
  const spawned = await on(join(root, 'link', 'state'), [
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
    const listed = await on(spelling, ['ls', '--json']);
    expect({ spelling, entries: JSON.parse(listed.stdout) }).toMatchObject({
      spelling,
      entries: [{ name, alive: true }],
    });
  }
});

test('a server that refuses umbel is an error, never a worker that has gone', async () => {
  await on(state, ['spawn', '--name', name, '--cwd', root, '--env', 'FAKE_CLAUDE_JSONL_DIR']);
  const sockets = join(root, 'tmux', `tmux-${process.getuid?.()}`);
  await chmod(sockets, 0o000);
  try {
    const status = await on(state, ['status', name, '--json']);
    expect(status.code).toBe(1);
    expect(status.stderr).toContain('TmuxError');
    const pruned = await on(state, ['prune', name]);
    expect(pruned.code).toBe(1);
  } finally {
    await chmod(sockets, 0o700);
  }
  const listed = await on(state, ['ls', '--json']);
  expect(JSON.parse(listed.stdout)).toMatchObject([{ name, alive: true }]);
});
