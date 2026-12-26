/**
 * jahala/umbel#167 end to end: opencode's plugin fires its stop on
 * session.status idle, and idle can land before the turn's final message is on
 * disk. A conductor that trusted that stop sent a follow-up and interrupted a
 * worker that was still finishing, so wait must hold the stop until the export
 * shows a completed reply.
 *
 * The fake fires the stop immediately, keeps `export` on a mid-turn shape, and
 * replaces it with a completed message only after a delay. A wait that trusts
 * the stop alone returns within milliseconds; one that reads the export waits
 * for the handback.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { sendFrom, umbel } from '../support/cli.ts';
import { type FakeWorker, FIXTURES, spawnWorker } from '../support/fakes.ts';

const at = bench();

// Longer than the time a stop alone would take to settle, and longer than the
// read-at-stop poll, so a wait that reads the export cannot return before it.
const FINAL_AFTER_MS = 1500;

const spawnOpencode = (fake: Record<string, string>): Promise<FakeWorker> =>
  spawnWorker(at, { provider: 'opencode', fake });
interface WaitPayload {
  reason?: string;
  message?: string;
}

async function waitForTurn(w: FakeWorker) {
  const since = await sendFrom(w.name, 'do the work', w.env);
  const started = Date.now();
  const waited = await umbel(['wait', '--json', w.name, '--since', String(since)], w.env);
  const payload = JSON.parse(waited.stdout) as WaitPayload;
  return { code: waited.code, payload, elapsedMs: Date.now() - started };
}

describe('umbel wait on an opencode stop that precedes the handback', () => {
  test('the stop is held until the export holds the final message', async () => {
    const w = await spawnOpencode({ FAKE_OPENCODE_FINAL_AFTER_MS: String(FINAL_AFTER_MS) });

    const { code, payload, elapsedMs } = await waitForTurn(w);

    expect(code).toBe(0);
    expect(payload.reason).toBe('stop');
    // The handback arrived, so no lag is reported.
    expect(payload.message).toBeUndefined();
    // The stop alone would have settled this in milliseconds; the final export
    // appears only after the delay, so the wait cannot have returned before it.
    expect(elapsedMs).toBeGreaterThanOrEqual(FINAL_AFTER_MS - 500);

    const read = await umbel(['read', w.name], w.env);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain('the final report');
  });

  test('a turn that ends with no final message is reported, not handed back as done', async () => {
    const w = await spawnOpencode({ FAKE_OPENCODE_FINAL_AFTER_MS: '0' });

    const { code, payload, elapsedMs } = await waitForTurn(w);

    expect(code).toBe(0);
    expect(payload.reason).toBe('stop');
    expect(payload.message).toContain('not in the transcript');
    // It held for the whole settle window rather than trusting the stop.
    expect(elapsedMs).toBeGreaterThanOrEqual(4000);
  });

  // A provider that answers 402 ends the turn, and opencode goes idle as it does
  // after a good one. Trusting that stop told the caller the work was done.
  test('a turn the provider refused is a failure, with the reason it gave', async () => {
    const recorded = join(FIXTURES, 'opencode', '1.18.18-refused-export.json');
    const w = await spawnOpencode({ FAKE_OPENCODE_FAILED_TURN: recorded });

    const { code, payload } = await waitForTurn(w);

    expect(payload).toMatchObject({ reason: 'provider-error', message: 'Insufficient balance' });
    expect(code).toBe(122);
  });
});
