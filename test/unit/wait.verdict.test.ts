import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PaneState } from '../../src/adapters/tmux.ts';
import type { Session } from '../../src/core/session.ts';
import type { WaitResult } from '../../src/operations/wait/result.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { FIXTURES } from '../support/fakes.ts';
import { recordedSession } from '../support/session.ts';

// What a wait makes of what tmux tells it. The tmux here says what a test has it say,
// at the moment it has it say it, which a real one cannot be made to do.

const at = bench();

interface ScriptedTmux {
  paneState?: () => Promise<PaneState>;
  capturePane?: () => Promise<string>;
}

async function waitOn(
  { paneState = async () => ({ exists: true, dead: false }), ...tmux }: ScriptedTmux,
  { timeoutMs = 30_000, ...worker }: { timeoutMs?: number } & Partial<Session> = {},
): Promise<WaitResult> {
  await recordedSession('worker', at.env, worker);
  const deps = { tmux: { paneState, ...tmux } } as never;
  return await waitFor({ name: 'worker', env: at.env, timeoutMs, deps });
}

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

describe('a timeout says what is on the screen', () => {
  test('it carries the pane', async () => {
    const pane = 'Hooks need review\n1. Review hooks\n2. Trust all and continue';
    const result = await waitOn({ capturePane: async () => pane }, { timeoutMs: 60 });
    expect(result).toMatchObject({ reason: 'timeout', stopped: false, paneSnapshot: pane });
  });

  test('a pane that cannot be read is left out, and the wait still ends', async () => {
    const capturePane = async () => {
      throw new Error('tmux gone');
    };
    const result = await waitOn({ capturePane }, { timeoutMs: 60 });
    expect(result.reason).toBe('timeout');
    expect(result.paneSnapshot).toBeUndefined();
  });
});

// umbel#98: a wait asked for 120s blocked for 46 minutes on a worker sitting at a
// login menu. The deadline was reported only when a look finished, and a look awaits
// tmux. Whatever the pane and tmux do, the deadline ends the wait.
describe('the deadline ends the wait', () => {
  test('while every tmux call hangs', async () => {
    const result = await waitOn({ paneState: never, capturePane: never }, { timeoutMs: 300 });
    expect(result.reason).toBe('timeout');
    expect(result.message).toContain('tmux did not answer');
  });

  test('with the last pane seen alive when the capture at the deadline hangs', async () => {
    let captures = 0;
    // The alive view is taken once, then tmux stops answering.
    const capturePane = () =>
      captures++ === 0 ? Promise.resolve('Sign in to continue') : never<string>();
    const result = await waitOn({ capturePane }, { timeoutMs: 300 });
    expect(result).toMatchObject({ reason: 'timeout', paneSnapshot: 'Sign in to continue' });
  });
});

// A pane's death reaches tmux in two steps: the pty closes (pane_dead = 1) and,
// moments later, the child is reaped and its status or signal recorded. On
// ubuntu's tmux 3.4 the liveness probe landed between the two and umbel settled
// `dead` with nothing recorded (jahala/umbel#89, CI on 5d8ceba), while the
// status was there a moment later (probe run 35047549038). The dead path must
// give tmux that moment.
describe('a death settles only once tmux has recorded how', () => {
  // A pane that is dead at once, and says how only after this many reads.
  function deadPane(after: number, how: Partial<PaneState>) {
    let reads = 0;
    const paneState = async (): Promise<PaneState> => {
      reads += 1;
      return { exists: true, dead: true, ...(reads > after ? how : {}) };
    };
    return { paneState, capturePane: async () => 'dying now' };
  }

  test('an exit status recorded a few reads after the pane died is carried', async () => {
    const result = await waitOn(deadPane(3, { exitCode: 3 }));
    expect(result).toMatchObject({ reason: 'dead', exitCode: 3, message: 'process exited 3' });
  });

  test('a signal recorded late, as a number, reads as its name', async () => {
    const result = await waitOn(deadPane(2, { signal: '15' }));
    expect(result).toMatchObject({ reason: 'dead', message: 'killed by SIGTERM' });
    expect(result.exitCode).toBeUndefined();
  });

  // The limit of the wait is far above the grace, so one that sat it out would say
  // `timeout`.
  test('a death tmux never records settles anyway, within a bounded grace', async () => {
    const result = await waitOn(deadPane(Number.POSITIVE_INFINITY, {}));
    expect(result).toMatchObject({
      reason: 'dead',
      message: 'process exited, tmux recorded no status',
    });
  });
});

// umbel#105: a worker that reaches its CLI's sign-in screen after spawn, for
// instance when its credentials expire, is asking a person to act. The wait
// ended at its deadline as `timeout`, which a conductor retries, and the retry
// met the same screen. It settles `input`, with the line and the pane.
describe('a worker at its sign-in screen', () => {
  const recorded = (name: string): Promise<string> =>
    readFile(join(FIXTURES, 'sign-in', `gemini-0.46.0-${name}.txt`), 'utf8');
  const PROMPT = 'How would you like to authenticate for this project?';
  const provider = 'gemini';

  test('settles input with the line, long before the deadline', async () => {
    const pane = await recorded('sign-in');
    const result = await waitOn({ capturePane: async () => pane }, { provider });
    expect(result).toMatchObject({ reason: 'input', inputReason: 'sign-in', paneSnapshot: pane });
    expect(result.message).toContain(PROMPT);
    expect(result.message).not.toContain('The screen shows:');
  });

  // umbel#166: gemini's panel names the failure beside the prompt. Reporting
  // only the prompt said "not signed in" and dropped the cause.
  test('carries the failure the screen shows beside the prompt', async () => {
    const pane = await recorded('sign-in-error');
    const result = await waitOn({ capturePane: async () => pane }, { provider });
    expect(result).toMatchObject({ reason: 'input', inputReason: 'sign-in' });
    for (const part of [
      PROMPT,
      'Failed to sign in. Message: This client is no longer supported for Gemini Code Assist',
      'https://antigravity.google',
    ]) {
      expect(result.message).toContain(part);
    }
  });

  test('a worker at work is left to finish', async () => {
    const capturePane = async () => '✦ Reading the repository';
    const result = await waitOn({ capturePane }, { provider, timeoutMs: 1_500 });
    expect(result.reason).toBe('timeout');
  });
});
