/**
 * jahala/umbel#121 end to end: the first claude prompt sent after spawn lands,
 * or the send fails.
 *
 * Claude Code 2.1.306 against a custom endpoint was still busy with startup
 * work when spawn's readiness check returned. A prompt typed at that moment and
 * submitted with no pause could lose its Enter: the whole prompt sat in the
 * input box and no turn started, while `send` reported success. The fake
 * reproduces the lost Enter with FAKE_CLAUDE_IGNORE_FIRST_ENTER, and claude's
 * UserPromptSubmit hook touches events/turn-start when a submitted prompt starts
 * a turn.
 */
import { describe, expect, test } from 'bun:test';
import { readMeta, writeMeta } from '../../src/adapters/state/index.ts';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { spawnWorker } from '../support/fakes.ts';

const at = bench();

describe('umbel spawn/send with claude — the first prompt lands, or the send fails', () => {
  test('the first send right after spawn exits 0 and its turn reaches stop', async () => {
    const w = await spawnWorker(at);

    const waited = await turn(w.name, 'say hello', w.env);
    expect(JSON.parse(waited.stdout.trim())).toMatchObject({ reason: 'stop' });
    expect(waited.code).toBe(0);
  });

  test('a first prompt whose Enter is lost makes send exit 1 naming the worker, never 0', async () => {
    const w = await spawnWorker(at, { fake: { FAKE_CLAUDE_IGNORE_FIRST_ENTER: '1' } });

    const sent = await umbel(['send', w.name, 'say hello'], w.env);

    expect(sent.code).toBe(1);
    expect(sent.stdout).toBe('');
    expect(sent.stderr).toContain(w.name);
    expect(sent.stderr).toMatch(/turn/i);
  });

  test('a lost first prompt does not stop the second send from landing', async () => {
    const w = await spawnWorker(at, { fake: { FAKE_CLAUDE_IGNORE_FIRST_ENTER: '1' } });

    const first = await umbel(['send', w.name, 'this one is lost'], w.env);
    expect(first.code).toBe(1);

    const waited = await turn(w.name, 'this one lands', w.env);
    expect(JSON.parse(waited.stdout.trim())).toMatchObject({ reason: 'stop' });
  });

  // Seen on 2.1.358: the prompt sat in the input box because its Enter landed
  // during startup. The text is on the screen, so pressing Enter again sends it.
  test('a prompt held in the input box is submitted again and its turn runs', async () => {
    const w = await spawnWorker(at, { fake: { FAKE_CLAUDE_HOLD_ENTERS: '2' } });

    const waited = await turn(w.name, 'say hello', w.env);
    expect(JSON.parse(waited.stdout.trim())).toMatchObject({ reason: 'stop' });
    const read = await umbel(['read', w.name], w.env);
    expect(read.stdout).toContain('Response to: say hello');
  });

  // Also 2.1.358: the turn was running, and the hook that reports it had not run
  // yet. Calling that a lost prompt makes a caller send it twice.
  test('a turn the screen shows running counts as started before its hook reports', async () => {
    const w = await spawnWorker(at, {
      fake: { FAKE_CLAUDE_NO_TURN_START: '1', FAKE_CLAUDE_DELAY: '4000' },
    });

    const sent = await umbel(['send', '--json', w.name, 'say hello'], w.env);
    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
  });

  // A worker records the turn-start signal it was launched with. One spawned by
  // an older umbel has no UserPromptSubmit hook, so checking it for a signal it
  // never sends would fail every send to a healthy, long-lived worker.
  test('send checks the signal the worker was launched with, not the one claude has today', async () => {
    const w = await spawnWorker(at, { fake: { FAKE_CLAUDE_IGNORE_FIRST_ENTER: '1' } });
    const { turnStartEvent, ...meta } = await readMeta(w.name, w.env);
    expect(turnStartEvent).toBe('turn-start');

    await writeMeta(w.name, meta, w.env);
    const sent = await umbel(['send', w.name, 'unchecked, as before'], w.env);

    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
  });
});
