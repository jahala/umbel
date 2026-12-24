import { expect, test } from 'bun:test';
import { killSession, newSession, paneState } from '../../src/adapters/tmux.ts';
import { endServersOfDeadRuns, socketOf } from '../support/test-servers.ts';

test('a run ends the tmux servers of runs that were killed, and no others', async () => {
  const killed = Bun.spawn(['true']);
  await killed.exited;
  const session = { name: 'left', cwd: '/tmp', cmd: ['sleep', '600'] };
  const gone = { UMBEL_TMUX_SOCKET: `${socketOf(killed.pid)}-x` };
  const own = { UMBEL_TMUX_SOCKET: `${socketOf(process.pid)}-x` };
  await Promise.all([newSession(session, gone), newSession(session, own)]);

  await endServersOfDeadRuns();

  expect((await paneState('left', gone)).exists).toBe(false);
  expect((await paneState('left', own)).exists).toBe(true);
  await killSession('left', own);
});
