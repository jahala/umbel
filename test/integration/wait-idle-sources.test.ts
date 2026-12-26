import { describe, expect, test } from 'bun:test';
import { send } from '../../src/operations/send/send.ts';
import type { WaitResult } from '../../src/operations/wait/result.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { spawnFake } from '../support/fakes.ts';

const at = bench();

// The idle net must measure stillness across every source umbel can see: the
// pane, the session's events directory and the transcript tree (for claude,
// the subagent transcripts beside the session's). A silent pane alone is not
// a wedged worker.
describe('waitFor — idle measured across pane, events and transcript tree', () => {
  const IDLE_MS = 1500;
  async function turnThat(does: Record<string, string>): Promise<WaitResult> {
    const { name } = await spawnFake(at, { env: does });
    const { sinceMtime } = await send({ name, prompt: 'go', env: at.env });
    const idle = { idleTimeoutMs: IDLE_MS, timeoutMs: 60_000 };
    return await waitFor({ name, sinceMtime, env: at.env, ...idle });
  }

  // A turn whose close outlasts the idle threshold: the moving source is the
  // only thing between the net and a wedged verdict, so it has to keep moving
  // through the close (umbel#130). Deliberately 2500 ms against 1500 ms, so a
  // source that stops early would settle idle on any machine, loaded or not.
  test.each([
    ['a subagent transcript grows', { FAKE_CLAUDE_SUBAGENT_MS: '4000' }],
    ['the pane keeps printing', { FAKE_CLAUDE_PANE_MS: '4000' }],
    [
      'a subagent still writes through a slow close',
      { FAKE_CLAUDE_SUBAGENT_MS: '2000', FAKE_CLAUDE_DELAY: '2500' },
    ],
    [
      'the pane keeps printing through a slow close',
      { FAKE_CLAUDE_PANE_MS: '2000', FAKE_CLAUDE_DELAY: '2500' },
    ],
  ])('settles stop, not idle, while %s', async (_, does) => {
    expect(await turnThat(does)).toMatchObject({ stopped: true, reason: 'stop' });
  });

  test('a worker whose every source is still settles idle at the threshold', async () => {
    const startedAt = Date.now();
    // Still for far longer than any wait here, so only the net can end it.
    const result = await turnThat({ FAKE_CLAUDE_HANG_MS: '600000' });
    expect(result).toMatchObject({ stopped: false, reason: 'idle' });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(IDLE_MS);
  });
});
