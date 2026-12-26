import { describe, expect, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readMeta, writeMeta } from '../../src/adapters/state/index.ts';
import { CodexProvider } from '../../src/core/providers/codex.ts';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { type FakeWorker, linesOf, spawnWorker } from '../support/fakes.ts';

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
const at = bench();

describe('umbel spawn/send with claude — the first prompt lands, or the send fails', () => {
  test('the first send right after spawn exits 0 and its turn reaches stop', async () => {
    const w = await spawnWorker(at);

    const waited = await turn(w.name, 'say hello', w.env);
    expect(waited).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });
  });

  test('a first prompt whose Enter is lost fails its send, naming the worker, and not the next', async () => {
    const w = await spawnWorker(at, { fake: { FAKE_CLAUDE_IGNORE_FIRST_ENTER: '1' } });

    const sent = await umbel(['send', w.name, 'this one is lost'], w.env);

    expect(sent.code).toBe(1);
    expect(sent.stdout).toBe('');
    expect(sent.stderr).toContain(w.name);
    expect(sent.stderr).toMatch(/turn/i);

    const waited = await turn(w.name, 'this one lands', w.env);
    expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });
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
const spawnOpencode = (fake: Record<string, string> = {}): Promise<FakeWorker> =>
  spawnWorker(at, { provider: 'opencode', fake });
describe('umbel spawn/send with opencode — the first prompt lands, or the send fails', () => {
  test('the first send right after spawn exits 0 and its turn reaches stop', async () => {
    const w = await spawnOpencode();

    const waited = await turn(w.name, 'say hello', w.env);
    expect(waited).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });
  });

  test('a first prompt the TUI drops fails its send, naming the worker, and not the next', async () => {
    const w = await spawnOpencode({ FAKE_OPENCODE_SWALLOW_FIRST_INPUT: '1' });

    const sent = await umbel(['send', w.name, 'this one is lost'], w.env);

    expect(sent.code).toBe(1);
    expect(sent.stdout).toBe('');
    expect(sent.stderr).toContain(w.name);
    expect(sent.stderr).toMatch(/turn/i);

    const waited = await turn(w.name, 'this one lands', w.env);
    expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });
  });
});

// The prompt lands, or the send fails (jahala/umbel#77), as a conductor sees it
// through the CLI. codex 0.154.0 keeps building its screen after the banner and
// can raise the trust dialog late, so spawn must return only once that dialog is
// answered and the idle prompt line has settled. A worker that swallows the
// submitting Enter still runs its turn. test/integration/send.test.ts has the one that
// never takes the paste.

const spawnCodex = async (fake: Record<string, string> = {}) => {
  const stdinLog = join(at.root, 'stdin.log');
  const worker = await spawnWorker(at, {
    provider: 'codex',
    // The startup recorded from 0.154.0.
    fake: { FAKE_CODEX_STARTUP: '0154', FAKE_CODEX_STDIN_LOG: stdinLog, ...fake },
  });
  return { ...worker, stdinLog, spawnedAt: Date.now() };
};

describe('umbel spawn/send with codex — the prompt lands, or the send fails', () => {
  test('spawn against the recorded 0.154.0 startup returns after the trust dialog is answered and the prompt line settled', async () => {
    const w = await spawnCodex();

    // The only thing typed into the worker so far is the Enter answering the
    // trust dialog, and spawn returned a full settle window after it.
    expect(await linesOf(w.stdinLog)).toEqual(['']);
    const answeredAt = (await stat(w.stdinLog)).mtimeMs;
    const settleMs = CodexProvider.readySettleMs ?? 0;
    expect(settleMs).toBeGreaterThan(0);
    expect(w.spawnedAt - answeredAt).toBeGreaterThanOrEqual(settleMs);

    const pane = await umbel(['capture', w.name], w.env);
    expect(pane.code).toBe(0);
    expect(pane.stdout).not.toMatch(/trust the contents of this directory/i);
    expect(pane.stdout).toMatch(/› Ask Codex to do anything/);

    const waited = await turn(w.name, 'go', w.env);
    expect(waited.code).toBe(0);
    expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });
    expect(await linesOf(w.stdinLog)).toEqual(['', 'go']);
  });

  test('send on a worker that swallows the first Enter exits 0 and wait reaches stop', async () => {
    const w = await spawnCodex({ FAKE_CODEX_SWALLOW_ENTERS: '1' });

    const waited = await turn(w.name, 'go', w.env);
    expect(waited.code).toBe(0);
    expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });
  });
});
