import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { repoPaths } from '../../src/adapters/git.ts';
import { defaultDeps } from '../../src/operations/deps.ts';
import { send } from '../../src/operations/send/send.ts';
import { type SpawnOpts, spawn } from '../../src/operations/spawn/spawn.ts';
import { read } from '../../src/operations/views/read.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { fakeOpts, linesOf } from '../support/fakes.ts';
import { git, gitRepo } from '../support/git.ts';
import { until } from '../support/until.ts';

// A read-only worker on the real operating system (umbel#92). The fake CLI runs
// one shell command as a tool call does, in a process of its own, and the
// command reports into the scratch directory what each write came to.

const at = bench();
const name = 'worker';

// A repository with one commit and a linked worktree, whose git state lives in
// the main one.
async function repository(): Promise<{ main: string; linked: string }> {
  const main = await gitRepo(join(at.root, 'repo'));
  const linked = join(at.root, 'linked');
  await writeFile(join(main, 'README.md'), 'as committed\n');
  await git(main, 'add', 'README.md');
  await git(main, 'commit', '-q', '-m', 'first');
  await git(main, 'worktree', 'add', '-q', '-b', 'side', linked);
  return { main, linked };
}

// A worker in `cwd` that runs one command beside its first turn.
const running = (command: string, cwd: string, extra: Partial<SpawnOpts> = {}): SpawnOpts =>
  fakeOpts(at, {
    name,
    cwd,
    readOnly: true,
    env: { FAKE_CLAUDE_BACKGROUND_CMD: command },
    ...extra,
  });
const attempt = (label: string, command: string): string =>
  `if ${command}; then echo ${label}=done; else echo ${label}=refused; fi >> "$UMBEL_SCRATCH/report" 2>/dev/null`;

// Runs one turn and returns what the command wrote to its scratch directory.
async function report(command: string, cwd: string): Promise<string[]> {
  const { env } = at;
  const { session } = await spawn(running(`${command}; echo end >> "$UMBEL_SCRATCH/report"`, cwd));
  const { sinceMtime } = await send({ name, prompt: 'look around', env });
  const settled = await waitFor({ name, sinceMtime, timeoutMs: 30_000, env });
  expect(settled.reason).toBe('stop');
  expect((await read({ name, env })).text).not.toBe('');
  // The command runs beside the turn, so its last line says it is through.
  const path = join(session.scratch ?? '', 'report');
  return await until('the end of the report', async () => {
    const lines = await linesOf(path);
    return lines.at(-1) === 'end' ? lines.slice(0, -1) : undefined;
  });
}

describe('spawn --read-only', () => {
  test('refuses every write to the repository, git state included, and finishes its turn', async () => {
    const { main, linked } = await repository();
    const lines = await report(
      [
        attempt('read', 'grep -q committed README.md'),
        attempt('log', 'git log -1 >/dev/null'),
        attempt('edit', 'echo changed > README.md'),
        attempt('new', 'touch new.txt'),
        attempt('switch', 'git checkout -q --detach'),
        attempt('branch', 'git branch other'),
        attempt('main', `touch ${main}/new.txt`),
        attempt('temp', 'touch "$(mktemp)"'),
      ].join('; '),
      linked,
    );
    expect(lines).toEqual([
      'read=done',
      'log=done',
      'edit=refused',
      'new=refused',
      'switch=refused',
      'branch=refused',
      'main=refused',
      'temp=done',
    ]);
    expect(await readFile(join(linked, 'README.md'), 'utf8')).toBe('as committed\n');
    expect(await git(linked, 'symbolic-ref', 'HEAD')).toBe('refs/heads/side');
  });

  test('a worker spawned without it writes, and has no scratch directory', async () => {
    const { linked } = await repository();
    const { session } = await spawn(running('touch written.txt', linked, { readOnly: undefined }));
    expect(session.scratch).toBeNull();
    await send({ name, prompt: 'write', env: at.env });
    await until('the file it writes', () => Bun.file(join(linked, 'written.txt')).exists());
  });

  test('a worker whose directory holds the home directory is refused', async () => {
    await expect(spawn(running('true', '/'))).rejects.toThrow(/home directory/);
  });

  // What it could not list, it could not close.
  test('a repository git cannot read is refused', async () => {
    const { main, linked } = await repository();
    expect(await repoPaths(at.root)).toEqual([]);
    await writeFile(join(linked, '.git'), 'gitdir: /nowhere/at/all\n');
    await expect(spawn(running('true', linked))).rejects.toThrow(/git could not say/);
    await writeFile(join(main, '.git/config'), '[core\n');
    await expect(spawn(running('true', main))).rejects.toThrow(/git could not say/);
  });

  test('a system whose tool does not work refuses the spawn and says why', async () => {
    const { linked } = await repository();
    const opts = running('true', linked, {
      deps: { confine: { ...defaultDeps.confine, platform: 'plan9' } },
    });
    await expect(spawn(opts)).rejects.toThrow(/plan9/);
  });
});
