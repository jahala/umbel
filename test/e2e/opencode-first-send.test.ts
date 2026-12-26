/**
 * jahala/umbel#116 end to end: the first prompt sent after spawn lands, or the
 * send fails.
 *
 * Real opencode 1.18.18 opens an asynchronous autoupdate modal seconds after
 * launch and keeps it up until it is answered. The modal holds the keyboard, so
 * the first pasted prompt and its Enter go to it: the input box stays empty and
 * no turn starts, while `send` reported success. The fake reproduces that with
 * FAKE_OPENCODE_SWALLOW_FIRST_INPUT (the prompt reaches no turn), and the plugin
 * elsewhere touches events/turn-start when a submitted prompt starts a turn.
 */
import { describe, expect, test } from 'bun:test';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { type FakeWorker, spawnWorker } from '../support/fakes.ts';

const at = bench();

const spawnOpencode = (fake: Record<string, string> = {}): Promise<FakeWorker> =>
  spawnWorker(at, { provider: 'opencode', fake });
describe('umbel spawn/send with opencode — the first prompt lands, or the send fails', () => {
  test('the first send right after spawn exits 0 and its turn reaches stop', async () => {
    const w = await spawnOpencode();

    const waited = await turn(w.name, 'say hello', w.env);
    expect(JSON.parse(waited.stdout.trim())).toMatchObject({ reason: 'stop' });
    expect(waited.code).toBe(0);
  });

  test('a first prompt the TUI drops makes send exit 1 naming the worker, never 0', async () => {
    const w = await spawnOpencode({ FAKE_OPENCODE_SWALLOW_FIRST_INPUT: '1' });

    const sent = await umbel(['send', w.name, 'say hello'], w.env);

    expect(sent.code).toBe(1);
    expect(sent.stdout).toBe('');
    expect(sent.stderr).toContain(w.name);
    expect(sent.stderr).toMatch(/turn/i);
  });

  test('a dropped first prompt does not stop the second send from landing', async () => {
    const w = await spawnOpencode({ FAKE_OPENCODE_SWALLOW_FIRST_INPUT: '1' });

    const first = await umbel(['send', w.name, 'this one is lost'], w.env);
    expect(first.code).toBe(1);

    const waited = await turn(w.name, 'this one lands', w.env);
    expect(JSON.parse(waited.stdout.trim())).toMatchObject({ reason: 'stop' });
  });
});
