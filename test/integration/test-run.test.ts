import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession, newSession, paneState } from '../../src/adapters/tmux.ts';
import { endedPid } from '../support/procs.ts';
import { clearDeadRuns, folderOf, socketOf } from '../support/test-run.ts';

test('a run ends the tmux servers of runs that were killed, and no others', async () => {
  const session = { name: 'left', cwd: '/tmp', cmd: ['sleep', '600'] };
  const gone = { UMBEL_TMUX_SOCKET: `${socketOf(await endedPid())}-x` };
  const own = { UMBEL_TMUX_SOCKET: `${socketOf(process.pid)}-x` };
  await Promise.all([newSession(session, gone), newSession(session, own)]);

  await clearDeadRuns();

  expect((await paneState('left', gone)).exists).toBe(false);
  expect((await paneState('left', own)).exists).toBe(true);
  await killSession('left', own);
});

test('a run clears the temp folders of runs that were killed, and keeps its own', async () => {
  const gone = folderOf(await endedPid());
  await mkdir(gone);
  await writeFile(join(gone, 'left.txt'), 'left');
  const own = await mkdtemp(join(tmpdir(), 'umbel-own-'));

  await clearDeadRuns();

  expect(existsSync(gone)).toBe(false);
  expect(existsSync(own)).toBe(true);
});

const testsWith = async (pattern: RegExp): Promise<string[]> => {
  const root = join(import.meta.dir, '..');
  const found: string[] = [];
  for await (const file of new Bun.Glob('**/*.ts').scan(root)) {
    if (pattern.test(await Bun.file(join(root, file)).text())) found.push(file);
  }
  return found;
};

// homedir() names the person's own home folder in a test process: see useOwnHome.
test('no test builds a path on the real home folder', async () => {
  expect(await testsWith(/join\(\s*homedir\(\)/)).toEqual([]);
});

// Without the pin, a call that names no state root goes to the server that holds the
// person's own workers.
test('nothing but the set-up of a run changes the tmux socket it is pinned to', async () => {
  const changes = /process\.env\.UMBEL_TMUX_SOCKET\s*(\?\?)?=[^=]|delete process\.env\.UMBEL_TMUX/;
  expect(await testsWith(changes)).toEqual(['setup.ts']);
});

// The inner run starts workers that keep their transcripts in the home folder.
test('a run that ends leaves nothing in the home folder, no temp folder and no tmux socket', async () => {
  const home = await mkdtemp(join(tmpdir(), 'umbel-outer-home-'));
  const temp = await mkdtemp(join(tmpdir(), 'umbel-inner-'));
  // tmux takes a socket path of about a hundred characters, no more.
  const sockets = await mkdtemp('/tmp/umbel-test-sockets-');
  try {
    const workers = './test/integration/spawn-reused-name.test.ts';
    const proc = Bun.spawn(['bun', 'test', '--timeout', '60000', workers], {
      cwd: join(import.meta.dir, '../..'),
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: undefined,
        XDG_DATA_HOME: undefined,
        CODEX_HOME: undefined,
        // Bun's own cache, which this run is not about.
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
        TMPDIR: temp,
        TMUX_TMPDIR: sockets,
        UMBEL_TMUX_SOCKET: undefined,
      },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    const [said, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);

    expect(said).toContain('\n 0 fail');
    expect(code).toBe(0);
    expect(await readdir(home, { recursive: true })).toEqual([]);
    expect(await readdir(temp)).toEqual([]);
    const [socketDir] = await readdir(sockets);
    expect(await readdir(join(sockets, socketDir ?? ''))).toEqual([]);
  } finally {
    await rm(sockets, { recursive: true, force: true });
  }
}, 60_000);
