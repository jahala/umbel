import { mkdirSync } from 'node:fs';
import { readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRunning } from '../../src/adapters/procs.ts';

// What one run of the suite makes on this machine: tmux servers named
// umbel-test-<pid of the run>, and one temp folder of that name for everything a
// test writes. The run clears both when it ends. One that is killed never gets
// there, and its servers would hold their fake workers for good (umbel#161), so
// each run also clears after the runs that are gone.

const TEMP_ROOT = tmpdir();
const SOCKETS = join(process.env.TMUX_TMPDIR ?? '/tmp', `tmux-${process.getuid?.() ?? 0}`);

export const socketOf = (pid: number): string => `umbel-test-${pid}`;
export const folderOf = (pid: number): string => join(TEMP_ROOT, `umbel-test-${pid}`);

// Sends every temp folder a test makes, here or in a process it starts, into
// this run's own.
export function useOwnTempFolder(): void {
  const folder = folderOf(process.pid);
  mkdirSync(folder, { recursive: true });
  process.env.TMPDIR = folder;
}

async function clear(mine: (pid: number) => boolean): Promise<void> {
  const ofMine = async (dir: string): Promise<string[]> =>
    (await readdir(dir).catch(() => [])).filter((name) => {
      const pid = Number(name.match(/^umbel-test-(\d+)(?:-|$)/)?.[1]);
      return Number.isInteger(pid) && mine(pid);
    });
  // Servers first: a worker still running would write to its folder again.
  await Promise.all(
    (await ofMine(SOCKETS)).map(async (socket) => {
      await Bun.spawn(['tmux', '-L', socket, 'kill-server'], { stderr: 'ignore' }).exited;
      await unlink(join(SOCKETS, socket)).catch(() => undefined);
    }),
  );
  await Promise.all(
    (await ofMine(TEMP_ROOT)).map((folder) =>
      rm(join(TEMP_ROOT, folder), { recursive: true, force: true, maxRetries: 5 }),
    ),
  );
}

export const clearDeadRuns = (): Promise<void> => clear((pid) => !isRunning(pid));
export const clearThisRun = (): Promise<void> => clear((pid) => pid === process.pid);
