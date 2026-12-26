import { beforeEach, describe, expect, test } from 'bun:test';
import { readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as gitAdapter from '../../src/adapters/git.ts';
import { readMeta } from '../../src/adapters/state/index.ts';
import { status } from '../../src/operations/views/status.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { spawnFake } from '../support/fakes.ts';
import { git, gitRepo } from '../support/git.ts';
import { recordedSession } from '../support/session.ts';
import { until } from '../support/until.ts';

/**
 * status reports the worker's workspace (jahala/umbel#153).
 *
 * A conductor sees whether a worker is alive, but not what it has done to its
 * tree. spawn records the cwd's HEAD, and status reads the worker's cwd against
 * it: the branch and HEAD now, the commits since spawn, and the changed and
 * untracked files plus the diff stat.
 *
 * Real git runs in a temp repository the test creates and removes. Git writes
 * never happen in the agent's own worktree.
 */
const at = bench();
const name = 'worker';
// A repository with two committed files, so a test can commit one change and
// leave another in the tree.
let repo = '';
let base = '';

const write = (file: string, text: string): Promise<void> => writeFile(join(repo, file), text);

async function commit(message: string): Promise<string> {
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', message);
  return await git(repo, 'rev-parse', 'HEAD');
}

beforeEach(async () => {
  repo = await gitRepo(join(at.root, 'repo'));
  await write('a.txt', 'base\n');
  await write('b.txt', 'base\n');
  base = await commit('two files');
});

const workspaceOf = async () => (await status({ name, env: at.env }))[0]?.workspace;
const branch = (): Promise<string> => git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');

describe('spawn records the head the workspace is measured from', () => {
  test('the cwd HEAD; null off git and in a repository with no commit', async () => {
    expect((await spawnFake(at, { name, cwd: repo })).baseHead).toBe(base);
    // On disk, where a later status reads it.
    expect((await readMeta(name, at.env)).baseHead).toBe(base);

    expect((await spawnFake(at)).baseHead).toBeNull();

    // `git init` and nothing else: HEAD is unborn, so there is nothing to
    // measure against yet.
    await git(at.cwd, 'init', '-q');
    expect((await spawnFake(at)).baseHead).toBeNull();
  });
});

describe('status — the workspace', () => {
  test('shows the commit, the uncommitted change and the untracked file', async () => {
    await recordedSession(name, at.env, { cwd: repo, baseHead: base });
    await write('a.txt', 'committed\n');
    const head = await commit('worker commit');
    await write('b.txt', 'edited\n');
    await write('c.txt', 'new\n');

    expect(await workspaceOf()).toMatchObject({
      branch: await branch(),
      head,
      baseHead: base,
      commits: [{ hash: head, subject: 'worker commit' }],
      // The tree right now: b.txt is changed, c.txt is untracked.
      changedFiles: 1,
      untrackedFiles: 1,
      // The work since spawn: a.txt committed and b.txt edited, one line each way.
      diffStat: { files: 2, insertions: 2, deletions: 2 },
    });
  });

  test('a worker outside git has no workspace', async () => {
    await recordedSession(name, at.env, { cwd: at.cwd });
    expect(await workspaceOf()).toBeNull();
  });

  test('a clean tree at the spawn commit has no commits and an empty diff stat', async () => {
    await recordedSession(name, at.env, { cwd: repo, baseHead: base });
    expect(await workspaceOf()).toMatchObject({
      commits: [],
      changedFiles: 0,
      untrackedFiles: 0,
      diffStat: { files: 0, insertions: 0, deletions: 0 },
    });
  });

  test('the table shows a one-line summary and --json carries the fields', async () => {
    await recordedSession(name, at.env, { cwd: repo, baseHead: base });
    await write('a.txt', 'committed\n');
    const head = await commit('worker commit');
    await write('c.txt', 'new\n');

    const human = await umbelHere(['status', name], at.env);
    expect(human.code).toBe(0);
    const row = human.stdout.split('\n').find((line) => line.startsWith(name));
    const summary = row?.split(/\s{2,}/)[5];
    for (const part of [await branch(), '1 commit', '1 untracked', '+1/-1']) {
      expect(summary).toContain(part);
    }

    const { stdout } = await umbelHere(['status', name, '--json'], at.env);
    expect(JSON.parse(stdout)[0].workspace.commits).toEqual([
      { hash: head, subject: 'worker commit' },
    ]);
  });
});

// Every read uses `git --no-optional-locks`, because a plain `git status`
// refreshes and rewrites `.git/index` when a file's stat info is stale. That
// takes `.git/index.lock` for a moment, and a worker committing at that instant
// fails with "index.lock exists".
describe('git reads never disturb a commit in the worker tree', () => {
  // Makes what the index knows of a file out of date, though its text is the same.
  const touched = async (file: string): Promise<void> => {
    const earlier = Date.now() / 1000 - 3600;
    await utimes(join(repo, file), earlier, earlier);
  };

  test('a status call while the worker commits does not make the commit fail', async () => {
    await recordedSession(name, at.env, { cwd: repo, baseHead: base });
    // The hook holds the commit open until some reads have been made, and they go on
    // to its end.
    const [open, release] = [join(at.root, 'open'), join(at.root, 'release')];
    await writeFile(
      join(repo, '.git/hooks/pre-commit'),
      `#!/bin/sh\ntouch '${open}'\nwhile [ ! -e '${release}' ]; do sleep 0.05; done\n`,
      { mode: 0o755 },
    );
    await write('a.txt', 'second\n');
    await git(repo, 'add', 'a.txt');
    await touched('a.txt');

    let over = false;
    const committing = git(repo, 'commit', '-q', '-m', 'from worker').finally(() => {
      over = true;
    });
    await until('the commit is under way', () => Bun.file(open).exists());
    for (let reads = 0; !over; reads += 1) {
      if (reads === 5) await writeFile(release, '');
      await workspaceOf();
    }
    // It fails when a read holds the lock it needs.
    await committing;
    expect(await git(repo, 'log', '-1', '--format=%s')).toBe('from worker');
  });

  test('a workspace read leaves the index byte for byte; a plain status rewrites it', async () => {
    const index = (): Promise<Buffer> => readFile(join(repo, '.git/index'));

    // The control: this proves the probe is sensitive. If the read wrote the
    // index, the assertion below would see it.
    await touched('a.txt');
    const beforeControl = await index();
    await git(repo, 'status', '--porcelain=v2', '--branch');
    expect((await index()).equals(beforeControl)).toBe(false);

    await touched('b.txt');
    const beforeRead = await index();
    expect(await gitAdapter.workspace(repo, base)).not.toBeNull();
    expect((await index()).equals(beforeRead)).toBe(true);
  });
});

// A listing without --all hides dead sessions, so it must not run git in every
// tombstone's cwd to build entries it then drops; a named status or --all still
// reads a dead worker's workspace, which says what it left behind.
describe('status reads a workspace only where it will be shown', () => {
  test('a dead session: not for the live listing, yes for --all and by name', async () => {
    await recordedSession(name, at.env, { cwd: at.cwd });
    let reads = 0;
    const workspace: typeof gitAdapter.workspace = async (...args) => {
      reads += 1;
      return await gitAdapter.workspace(...args);
    };
    const asked = { env: at.env, deps: { git: { ...gitAdapter, workspace } } };

    await status(asked);
    expect(reads).toBe(0);
    await status({ ...asked, all: true });
    expect(reads).toBe(1);
    await status({ ...asked, name });
    expect(reads).toBe(2);
  });
});
