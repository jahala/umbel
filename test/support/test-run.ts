import { mkdirSync } from 'node:fs';
import { readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRunning } from '../../src/adapters/procs.ts';

// What one run of the suite makes on this machine: tmux servers named
// umbel-test-<pid of the run>, and one temp folder of that name for everything a
// test writes, with the home folder its workers get in it. The run clears both when
// it ends. One that is killed never gets there, and its servers would hold their fake
// workers for good (umbel#161), so each run also clears after the runs that are gone.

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

// umbel's state root for a command line that is given none. Without it one runs on
// the person's own ~/.umbel, records and workers.
export function useOwnState(): void {
  process.env.UMBEL_STATE = join(folderOf(process.pid), 'state');
}

// Gives everything the run starts a home folder of its own. A worker keeps its
// transcripts and its settings in the home folder, and in the person's they would
// join the history of the real CLI.
//
// Bun reads HOME for os.homedir() once, as it starts, so in the test process itself
// homedir() still names the person's. No test may join a path to it.
export function useOwnHome(): void {
  const home = join(folderOf(process.pid), 'home');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  process.env.XDG_DATA_HOME = join(home, '.local', 'share');
  process.env.CODEX_HOME = join(home, '.codex');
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
