import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isRunning } from '../../src/adapters/procs.ts';

// The tmux servers this suite starts, named umbel-test-<pid of the run>. A run
// that is killed never reaches its own cleanup, and its servers would hold their
// fake workers for good (umbel#161), so each run also ends the servers of the
// runs that are gone.

const SOCKETS = join(process.env.TMUX_TMPDIR ?? '/tmp', `tmux-${process.getuid?.() ?? 0}`);

export const socketOf = (pid: number): string => `umbel-test-${pid}`;

async function endServers(mine: (pid: number) => boolean): Promise<void> {
  const sockets = await readdir(SOCKETS).catch(() => []);
  await Promise.all(
    sockets.map(async (socket) => {
      const pid = Number(socket.match(/^umbel-test-(\d+)(?:-|$)/)?.[1]);
      if (!Number.isInteger(pid) || !mine(pid)) return;
      await Bun.spawn(['tmux', '-L', socket, 'kill-server'], { stderr: 'ignore' }).exited;
      await unlink(join(SOCKETS, socket)).catch(() => undefined);
    }),
  );
}

export const endServersOfDeadRuns = (): Promise<void> => endServers((pid) => !isRunning(pid));
export const endServersOfThisRun = (): Promise<void> => endServers((pid) => pid === process.pid);
