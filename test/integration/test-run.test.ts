import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession, newSession, paneState } from '../../src/adapters/tmux.ts';
import { clearDeadRuns, folderOf, socketOf } from '../support/test-run.ts';

async function killedRun(): Promise<number> {
  const killed = Bun.spawn(['true']);
  await killed.exited;
  return killed.pid;
}

test('a run ends the tmux servers of runs that were killed, and no others', async () => {
  const session = { name: 'left', cwd: '/tmp', cmd: ['sleep', '600'] };
  const gone = { UMBEL_TMUX_SOCKET: `${socketOf(await killedRun())}-x` };
  const own = { UMBEL_TMUX_SOCKET: `${socketOf(process.pid)}-x` };
  await Promise.all([newSession(session, gone), newSession(session, own)]);

  await clearDeadRuns();

  expect((await paneState('left', gone)).exists).toBe(false);
  expect((await paneState('left', own)).exists).toBe(true);
  await killSession('left', own);
});

test('a run clears the temp folders of runs that were killed, and keeps its own', async () => {
  const gone = folderOf(await killedRun());
  await mkdir(gone);
  await writeFile(join(gone, 'left.txt'), 'left');
  const own = await mkdtemp(join(tmpdir(), 'umbel-own-'));

  await clearDeadRuns();

  expect(existsSync(gone)).toBe(false);
  expect(existsSync(own)).toBe(true);
});

test('a run that ends leaves no temp folder and no tmux socket', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'umbel-inner-'));
  // tmux takes a socket path of about a hundred characters, no more.
  const sockets = await mkdtemp('/tmp/umbel-test-sockets-');
  try {
    const proc = Bun.spawn(['bun', 'test', './test/integration/tmux-isolation.test.ts'], {
      cwd: join(import.meta.dir, '../..'),
      env: {
        ...process.env,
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
    expect(await readdir(temp)).toEqual([]);
    const [socketDir] = await readdir(sockets);
    expect(await readdir(join(sockets, socketDir ?? ''))).toEqual([]);
  } finally {
    await rm(sockets, { recursive: true, force: true });
  }
}, 60_000);
