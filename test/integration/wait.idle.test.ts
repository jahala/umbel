import { describe, expect, test } from 'bun:test';
import { send } from '../../src/operations/send/send.ts';
import type { SpawnOpts } from '../../src/operations/spawn/spawn.ts';
import type { WaitResult } from '../../src/operations/wait/result.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { spawnFake } from '../support/fakes.ts';

const at = bench();

// An idle result must say what stayed still and for how long, so a conductor
// can judge a wedged worker without watching its pane. Every source is named;
// one umbel could not resolve reads as unresolved instead of vanishing.

const IDLE_MS = 1500;

function stillSeconds(message: string, source: string): number {
  const match = new RegExp(`\\b${source} still (\\d+(?:\\.\\d+)?)s\\b`).exec(message);
  expect(match).not.toBeNull();
  return Number(match?.[1]);
}

// Waits, with the idle net set, on a turn that goes nowhere.
async function idleOn(worker: Partial<SpawnOpts>): Promise<WaitResult> {
  const { name } = await spawnFake(at, worker);
  const { sinceMtime } = await send({ name, prompt: 'go', env: at.env });
  const idle = { idleTimeoutMs: IDLE_MS, timeoutMs: 60_000 };
  return await waitFor({ name, sinceMtime, env: at.env, ...idle });
}

describe('waitFor — idle message names every source and its stillness', () => {
  test('a hung claude worker names pane, events, transcript and subagents with numbers', async () => {
    const result = await idleOn({ env: { FAKE_CLAUDE_HANG_MS: '600000' } });

    expect(result.reason).toBe('idle');
    const message = result.message ?? '';
    expect(message).toMatch(/^idle \d+(?:\.\d+)?s: /);
    for (const source of ['pane', 'events', 'transcript']) {
      expect(stillSeconds(message, source)).toBeGreaterThanOrEqual(IDLE_MS / 1000);
    }
    expect(message).toMatch(/\bsubagents (none|still \d+(?:\.\d+)?s)\b/);
    expect(message).not.toContain('unresolved');
  });

  test('an opencode worker, which has no transcript file, reads transcript unresolved', async () => {
    const env = { FAKE_OPENCODE_DELAY: '600000' };
    const result = await idleOn({ provider: 'opencode', env });

    expect(result.reason).toBe('idle');
    const message = result.message ?? '';
    expect(stillSeconds(message, 'pane')).toBeGreaterThanOrEqual(IDLE_MS / 1000);
    expect(stillSeconds(message, 'events')).toBeGreaterThanOrEqual(IDLE_MS / 1000);
    expect(message).toMatch(/\btranscript unresolved\b/);
  });
});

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
