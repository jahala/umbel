import { describe, expect, test } from 'bun:test';
import { capturePane } from '../../src/adapters/tmux.ts';
import { TmuxError } from '../../src/core/errors.ts';
import { bench } from '../support/bench.ts';
import { withEnv } from '../support/cli.ts';
import { hasSession, pathWithTmux } from '../support/tmux.ts';

const at = bench();

// umbel#98: every deadline umbel keeps is evaluated between tmux calls, and a
// tmux call had no bound of its own. A client that never answers held a wait
// past its timeout, and the poll behind it kept starting more. A call that goes
// unanswered is ended and reported.
describe('a tmux call that goes unanswered', () => {
  const unanswered = async (call: () => Promise<unknown>): Promise<unknown> =>
    await withEnv({ PATH: await pathWithTmux(at, 'exec sleep 600') }, () =>
      call().catch((err: unknown) => err),
    );

  test('ends at its bound and says so', async () => {
    const err = await unanswered(() => capturePane('nobody', 5));
    expect(err).toBeInstanceOf(TmuxError);
    expect((err as TmuxError).message).toContain('did not answer');
  });

  // A silent tmux says nothing about the session. Reporting "no such session"
  // here would turn an unresponsive server into a worker declared gone.
  test('is not read as a session that does not exist', async () => {
    expect(await unanswered(() => hasSession('nobody'))).toBeInstanceOf(TmuxError);
  });
});
