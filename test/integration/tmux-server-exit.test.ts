import { afterAll, describe, expect, test } from 'bun:test';
import { killSession, newSession, paneState } from '../../src/adapters/tmux.ts';
import { socketOf } from '../support/test-run.ts';

// A tmux server ends with its last session, and answers a client that reaches
// it on its way out with an error. Killing the only worker and starting the
// next one is ordinary use, so none of those answers may reach a caller.

const ENV = { UMBEL_TMUX_SOCKET: `${socketOf(process.pid)}-exit` };
const cmd = ['sleep', '60'];
const cwd = process.cwd();

afterAll(async () => {
  await killSession('last', ENV);
  await killSession('next', ENV);
});

describe('a server whose last session is ending', () => {
  test('takes the next worker, every time', async () => {
    for (let i = 0; i < 40; i++) {
      await newSession({ name: 'last', cwd, cmd }, ENV);
      await Promise.all([
        killSession('last', ENV),
        Bun.sleep(i % 8).then(() => newSession({ name: 'next', cwd, cmd }, ENV)),
      ]);
      expect((await paneState('next', ENV)).exists).toBe(true);
      await killSession('next', ENV);
    }
  });

  test('says the worker is gone, every time', async () => {
    for (let i = 0; i < 40; i++) {
      await newSession({ name: 'last', cwd, cmd }, ENV);
      const looks = [0, 1, 2, 3, 4, 5].map(async (ms) => {
        await Bun.sleep(ms);
        return await paneState('last', ENV);
      });
      await killSession('last', ENV);
      await Promise.all(looks);
      expect((await paneState('last', ENV)).exists).toBe(false);
    }
  });
});
