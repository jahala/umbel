import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../src/adapters/exec.ts';
import { repoPaths } from '../../src/adapters/git.ts';
import { killSession, paneState } from '../../src/adapters/tmux.ts';
import { ReadOnlyUnavailableError } from '../../src/core/errors.ts';
import { read } from '../../src/operations/read.ts';
import { send } from '../../src/operations/send.ts';
import { type SpawnOpts, spawn } from '../../src/operations/spawn.ts';
import { waitFor } from '../../src/operations/wait.ts';

// A read-only worker on the real operating system (umbel#92). The fake CLI runs
// one shell command as a tool call does, in a process of its own, and the
// command reports into the scratch directory what each write came to.

const FAKE_CLAUDE = join(import.meta.dir, '../fixtures/fake-claude.sh');
const RUN_ID = randomBytes(4).toString('hex');
const CREATED: string[] = [];
let tmpDir = '';

afterEach(async () => {
  const env = { UMBEL_STATE: join(tmpDir, 'state') };
  await Promise.all(CREATED.splice(0).map((n) => killSession(n, env).catch(() => undefined)));
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  tmpDir = '';
});

// A repository with one commit and a linked worktree, whose git state lives in
// the main one.
async function repository(): Promise<{ main: string; linked: string }> {
  tmpDir = await realpath(await mkdtemp(join(tmpdir(), 'umbel-read-only-')));
  const main = join(tmpDir, 'repo');
  const linked = join(tmpDir, 'linked');
  await mkdir(main);
  const git = (...args: string[]): Promise<string> =>
    run(['git', '-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  await git('init', '-q', '-b', 'main');
  await writeFile(join(main, 'README.md'), 'as committed\n');
  await git('add', 'README.md');
  await git('commit', '-q', '-m', 'first');
  await git('worktree', 'add', '-q', '-b', 'side', linked);
  return { main, linked };
}

function options(cwd: string, command: string, extra: Partial<SpawnOpts> = {}): SpawnOpts {
  const name = `ro${RUN_ID}${CREATED.length}`;
  CREATED.push(name);
  const state = join(tmpDir, 'state');
  return {
    name,
    cwd,
    bin: FAKE_CLAUDE,
    readOnly: true,
    env: {
      UMBEL_STATE: state,
      FAKE_CLAUDE_JSONL_DIR: join(state, 'projects'),
      FAKE_CLAUDE_HOOK: join(state, 'hooks', 'stop.sh'),
      FAKE_CLAUDE_BACKGROUND_CMD: command,
    },
    ...extra,
  };
}

const attempt = (label: string, command: string): string =>
  `if ${command}; then echo ${label}=done; else echo ${label}=refused; fi >> "$UMBEL_SCRATCH/report" 2>/dev/null`;

// Runs one turn and returns what the command wrote to its scratch directory.
async function report(opts: SpawnOpts): Promise<string[]> {
  const { session } = await spawn(opts);
  const { name } = session;
  const { env } = opts;
  if (session.scratch === null) throw new Error('a read-only worker has a scratch directory');
  const { sinceMtime } = await send({ name, prompt: 'look around', env });
  const settled = await waitFor({ name, condition: 'stop', sinceMtime, timeoutMs: 20_000, env });
  expect(settled.reason).toBe('stop');
  expect((await read({ name, env })).text).not.toBe('');
  // The command runs beside the turn, so its last line says it is through.
  const path = join(session.scratch, 'report');
  for (let i = 0; i < 200; i++) {
    const lines = (await readFile(path, 'utf8').catch(() => '')).split('\n');
    if (lines.includes('end')) return lines.filter((l) => l !== '' && l !== 'end');
    await Bun.sleep(50);
  }
  throw new Error('the command never finished its report');
}

describe('spawn --read-only', () => {
  test('refuses every write to the repository, git state included, and finishes its turn', async () => {
    const { main, linked } = await repository();
    const lines = await report(
      options(
        linked,
        [
          attempt('read', 'grep -q committed README.md'),
          attempt('log', 'git log -1 >/dev/null'),
          attempt('edit', 'echo changed > README.md'),
          attempt('new', 'touch new.txt'),
          attempt('switch', 'git checkout -q --detach'),
          attempt('branch', 'git branch other'),
          attempt('main', `touch ${main}/new.txt`),
          attempt('temp', 'touch "$(mktemp)"'),
          'echo end >> "$UMBEL_SCRATCH/report"',
        ].join('; '),
      ),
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
    expect((await run(['git', '-C', linked, 'symbolic-ref', 'HEAD'])).trim()).toBe(
      'refs/heads/side',
    );
  });

  test('a worker spawned without it writes, and has no scratch directory', async () => {
    const { linked } = await repository();
    const opts = options(linked, 'touch written.txt', { readOnly: undefined });
    const { session } = await spawn(opts);
    expect(session.scratch).toBeNull();
    const { sinceMtime } = await send({ name: session.name, prompt: 'write', env: opts.env });
    await waitFor({
      name: session.name,
      condition: { file: join(linked, 'written.txt') },
      sinceMtime,
      timeoutMs: 20_000,
      env: opts.env,
    });
    expect(await Bun.file(join(linked, 'written.txt')).exists()).toBe(true);
  });

  // gemini reads its hooks from the directory it works in, so umbel itself
  // would have to write there.
  test('a provider whose own files go in the repository is refused by name', async () => {
    const { linked } = await repository();
    const opts = options(linked, 'true', { provider: 'gemini' });
    await expect(spawn(opts)).rejects.toThrow(/'gemini'.*\.gemini\/settings\.json/s);
    await expect(spawn(opts)).rejects.toBeInstanceOf(ReadOnlyUnavailableError);
    expect(await Bun.file(join(linked, '.gemini/settings.json')).exists()).toBe(false);
    expect((await paneState(opts.name ?? '', opts.env)).exists).toBe(false);
  });

  test('a worker whose directory holds the home directory is refused', async () => {
    await repository();
    const opts = options('/', 'true');
    await expect(spawn(opts)).rejects.toThrow(/home directory/);
  });

  // What it could not list, it could not close.
  test('a repository git cannot read is refused', async () => {
    const { main, linked } = await repository();
    expect(await repoPaths(tmpDir)).toEqual([]);
    await writeFile(join(linked, '.git'), 'gitdir: /nowhere/at/all\n');
    await expect(spawn(options(linked, 'true'))).rejects.toThrow(/git could not say/);
    await writeFile(join(main, '.git/config'), '[core\n');
    await expect(spawn(options(main, 'true'))).rejects.toThrow(/git could not say/);
  });

  test('a system whose tool does not work refuses the spawn and says why', async () => {
    const { linked } = await repository();
    const { defaultDeps } = await import('../../src/operations/deps.ts');
    const opts = options(linked, 'true', {
      deps: { confine: { ...defaultDeps.confine, platform: 'plan9' } },
    });
    await expect(spawn(opts)).rejects.toThrow(/plan9/);
  });
});
