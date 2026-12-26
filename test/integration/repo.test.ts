/**
 * A session records the repository it runs in (jahala/umbel#65).
 *
 * A conductor runs many workers, often several worktrees of one repository, and
 * a listing had nothing to say which sessions belonged to whom. Spawn reads the
 * repository once, while the cwd is known, and records it in meta.json; `ls`
 * shows its folder name and `--repo` keeps only one repository.
 *
 * The repository is the top-level of the MAIN working tree, so every linked
 * worktree of one repository records the same path. `git worktree list
 * --porcelain` names it first whatever worktree it runs from; the tests drive
 * real git in a temp repository to hold that.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { repoRoot } from '../../src/adapters/git.ts';
import { status } from '../../src/operations/views/status.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { spawnFake } from '../support/fakes.ts';
import { git, gitRepo } from '../support/git.ts';
import { bareSession, forgetField } from '../support/session.ts';

const at = bench();
const name = 'worker';
// A repository with one commit, and a linked worktree of it. The bench's own cwd
// belongs to no repository.
let repo = '';
let worktree = '';

beforeEach(async () => {
  repo = await gitRepo(join(at.root, 'main-repo'));
  worktree = join(at.root, 'main-repo-wt');
  await git(repo, 'worktree', 'add', '-q', '--detach', worktree);
});

const cli = (...args: string[]) => umbelHere(args, at.env);

describe('repoRoot', () => {
  test('names the main worktree from the checkout and from a linked worktree', async () => {
    expect(await repoRoot(repo)).toBe(repo);
    expect(await repoRoot(worktree)).toBe(repo);
    // A caller may pass any path in the repository, not only its top.
    await mkdir(join(repo, 'src'));
    expect(await repoRoot(join(repo, 'src'))).toBe(repo);
  });

  test('is null outside a git repository', async () => {
    expect(await repoRoot(at.cwd)).toBeNull();
  });
});

describe('spawn records the repository', () => {
  test('a checkout and a linked worktree record the same main worktree; off git is null', async () => {
    expect((await spawnFake(at, { cwd: repo })).repo).toBe(repo);
    expect((await spawnFake(at)).repo).toBeNull();
    expect((await spawnFake(at, { name, cwd: worktree })).repo).toBe(repo);

    // And the record survives to disk, where a later listing reads it.
    expect((await status({ name, env: at.env }))[0]?.repo).toBe(repo);
  });
});

describe('status — repo filter', () => {
  test('keeps that repository, resolving a worktree path to its main worktree', async () => {
    await bareSession('inside', at.env, ['bash'], { repo });
    await bareSession('outside', at.env);
    // Any path inside the repository asks for the same repository.
    for (const path of [worktree, repo]) {
      const listed = await status({ env: at.env, repo: path });
      expect(listed.map((entry) => String(entry.name))).toEqual(['inside']);
    }
  });

  test('a session from before the field is recorded has no repo', async () => {
    await bareSession(name, at.env, ['bash'], { repo });
    await forgetField(name, at.env, 'repo');
    expect((await status({ name, env: at.env }))[0]?.repo).toBeNull();

    const { code, stdout } = await cli('status', name);
    expect(code).toBe(0);
    const row = stdout.split('\n').find((line) => line.startsWith(name));
    // Columns are joined by two spaces; REPO is the fifth, after NAME, HOST,
    // STATUS and RUNNING.
    expect(row?.split(/\s{2,}/)[4]).toBe('—');
  });
});

describe('ls', () => {
  test('shows the repository folder name and filters with --repo', async () => {
    await bareSession('inside', at.env, ['bash'], { repo });
    await bareSession('outside', at.env);

    const filtered = await cli('ls', '--repo', worktree);
    expect(filtered.code).toBe(0);
    // The folder name, not the full path, and it appears nowhere else in the row.
    for (const part of ['REPO', 'main-repo', 'inside']) expect(filtered.stdout).toContain(part);
    expect(filtered.stdout).not.toContain('outside');

    // Outside any repository nothing matches: a session records null there.
    const none = await cli('ls', '--repo', at.cwd);
    expect(none.code).toBe(0);
    expect(none.stdout).not.toContain('inside');
    expect(none.stdout).not.toContain('outside');

    // A bare --repo is refused, not read as "every repository".
    expect(await cli('ls', '--repo')).toEqual({
      code: 2,
      stdout: '',
      stderr: 'umbel: ls: --repo needs a value: --repo PATH\n',
    });
  });
});
