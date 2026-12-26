import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { sendFrom, umbel } from '../support/cli.ts';
import { type FakeWorker, FIXTURES, spawnWorker } from '../support/fakes.ts';
import { until } from '../support/until.ts';

// A turn claude's provider refused ends with no stop. Its StopFailure hook says so
// at once, and what it says decides the reason: a person has to act, or trying
// again may work (umbel#75, umbel#129, umbel#204, umbel#207). Each payload is one
// that 2.1.358 sent.

const at = bench();
const recorded = (name: string): string => join(FIXTURES, 'refused', `claude-2.1.358-${name}.json`);

async function started(fake: Record<string, string>): Promise<FakeWorker> {
  const w = await spawnWorker(at, { fake });
  await sendFrom(w.name, 'go', w.env);
  return w;
}

async function waited(w: FakeWorker) {
  const { stdout, code } = await umbel(['wait', w.name, '--json', '--timeout', '30s'], w.env);
  const { reason, inputReason, message } = JSON.parse(stdout);
  return { code, reason, inputReason, message };
}

describe('a turn the provider of claude refused', () => {
  test.each([
    [
      'usage-limit',
      { code: 126, reason: 'input', inputReason: 'idle' },
      "You've hit your limit · resets 7:35pm (Europe/Oslo)",
    ],
    [
      '402',
      { code: 126, reason: 'input', inputReason: 'idle' },
      'API Error: 402 Insufficient Balance',
    ],
    [
      'signed-out',
      { code: 126, reason: 'input', inputReason: 'sign-in' },
      'claude is asking a person to sign in: "Not logged in · Please run /login"',
    ],
    ['500', { code: 122, reason: 'provider-error', inputReason: undefined }, 'API Error: 500'],
    [
      'no-model',
      { code: 122, reason: 'provider-error', inputReason: undefined },
      "There's an issue with the selected model",
    ],
  ])('%s ends the wait at once, for the reason a caller can act on', async (name, how, words) => {
    const w = await started({ FAKE_CLAUDE_REFUSED: recorded(name) });
    const { message, ...rest } = await waited(w);
    expect(rest).toEqual(how);
    expect(message).toStartWith(words);
  });

  // claude's idle notification follows a minute later, and says nothing of it.
  test('is still what a later look finds, after the idle notification', async () => {
    const w = await started({ FAKE_CLAUDE_REFUSED: recorded('500') });
    await waited(w);
    await until('claude says it is idle', async () =>
      (await umbel(['capture', w.name], w.env)).stdout.includes('reminded'),
    );
    expect(await waited(w)).toMatchObject({ code: 122, reason: 'provider-error' });
    const [entry] = JSON.parse((await umbel(['status', w.name, '--json'], w.env)).stdout);
    expect(entry).toMatchObject({ state: 'idle', needsInput: false });
  });

  // The Agent tool hands the refusal to the main turn, which goes on.
  test('is not the turn of the worker when a helper of it was refused', async () => {
    const w = await started({
      FAKE_CLAUDE_HELPER_REFUSED: recorded('helper'),
      FAKE_CLAUDE_DELAY: '1500',
    });
    expect(await waited(w)).toMatchObject({ code: 0, reason: 'stop' });
  });
});
