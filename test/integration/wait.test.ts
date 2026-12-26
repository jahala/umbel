import { describe, expect, test } from 'bun:test';
import { utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  eventMtime,
  eventPath,
  eventsDir,
  fileExists,
  readDead,
} from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { kill } from '../../src/operations/cleanup/kill.ts';
import { send } from '../../src/operations/send/send.ts';
import type { SpawnOpts } from '../../src/operations/spawn/spawn.ts';
import { read } from '../../src/operations/views/read.ts';
import type { WaitResult } from '../../src/operations/wait/result.ts';
import { type WaitOpts, waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { spawnFake } from '../support/fakes.ts';
import { bareSession, notified, recordedSession } from '../support/session.ts';
import { until } from '../support/until.ts';
import { actMidWait } from '../support/wait.ts';

const at = bench();
const name = 'worker';

const wait = (opts: Partial<WaitOpts> = {}): Promise<WaitResult> =>
  waitFor({ name, env: at.env, timeoutMs: 30_000, ...opts });
const midWait = (act: () => unknown, opts: Partial<WaitOpts> = {}): Promise<WaitResult> =>
  actMidWait({ name, env: at.env, ...opts }, act);
const type = async (prompt: string): Promise<number> =>
  (await send({ name, prompt, env: at.env })).sinceMtime;
const stopped = (): Promise<unknown> =>
  until('the stop hook', () => eventMtime(name, 'stop', at.env));

describe('waitFor — stop', () => {
  test('returns reason=stop when fake-claude fires the hook', async () => {
    await spawnFake(at, { name });
    const result = await wait({ sinceMtime: await type('hello') });
    expect(result).toMatchObject({ stopped: true, reason: 'stop' });
  });

  // A completed turn is not a crash: the real condition is looked at before liveness.
  test('returns at once for a stop that already fired, of a worker that is gone', async () => {
    await spawnFake(at, { name });
    await type('hello');
    await stopped();
    expect(await wait({ sinceMtime: 0 })).toMatchObject({ stopped: true, reason: 'stop' });
    await tmux.killSession(name);
    expect(await wait({ sinceMtime: 0 })).toMatchObject({ stopped: true, reason: 'stop' });
  });
});

describe('waitFor — timeout and abort', () => {
  test('returns reason=timeout, stopped=false when timeout fires first', async () => {
    await bareSession(name, at.env);
    const result = await wait({ condition: { timeout: 300 } });
    expect(result).toMatchObject({ stopped: false, reason: 'timeout' });
  });

  test('returns reason=aborted when signal already aborted before call', async () => {
    await bareSession(name, at.env);
    const result = await wait({ signal: AbortSignal.abort() });
    expect(result).toMatchObject({ stopped: false, reason: 'aborted' });
  });

  test('external signal abort mid-wait returns reason=aborted', async () => {
    await bareSession(name, at.env);
    const call = new AbortController();
    const result = await midWait(() => call.abort(), { signal: call.signal });
    expect(result).toMatchObject({ stopped: false, reason: 'aborted' });
  });
});

describe('waitFor — file, pattern and composed conditions', () => {
  test('returns reason=file when target file is created mid-wait', async () => {
    await bareSession(name, at.env);
    const file = join(at.root, 'signal.txt');
    const condition = { any: [{ file }, { timeout: 30_000 }] };
    const result = await midWait(() => writeFile(file, 'done'), { condition });
    expect(result).toMatchObject({ stopped: true, reason: 'file' });
  });

  test('all: a file that is there does not end the wait before the stop', async () => {
    await spawnFake(at, { name, env: { FAKE_CLAUDE_DELAY: '1000' } });
    const file = join(at.root, 'present');
    await writeFile(file, 'ready');
    const sinceMtime = await type('hello');
    const result = await wait({ condition: { all: ['stop', { file }] }, sinceMtime });
    expect(result.reason).toBe('stop');
    expect(await eventMtime(name, 'stop', at.env)).toBeGreaterThan(sinceMtime);
  });

  test('pattern: ends when the pane shows it', async () => {
    await bareSession(name, at.env, ['bash', '-c', 'sleep 0.5; echo READY-NOW; exec sleep 60']);
    const result = await wait({ condition: { pattern: '^READY-\\w+' } });
    expect(result).toMatchObject({ stopped: true, reason: 'pattern' });
  });
});

// A worker that crashed or exited without firing the stop hook.
describe('waitFor — dead session', () => {
  test('a worker that finished its turn in the instant before it went settles stop', async () => {
    await bareSession(name, at.env, ['true']);
    // Its turn ends between the look at its files and the look at its pane.
    const paneState: typeof tmux.paneState = async (...args) => {
      const pane = await tmux.paneState(...args);
      if (pane.dead) await writeFile(eventPath(name, 'stop', at.env), '');
      return pane;
    };
    const result = await wait({ sinceMtime: 0, deps: { tmux: { ...tmux, paneState } } });
    expect(result).toMatchObject({ stopped: true, reason: 'stop' });
  });

  // A wait that did not notice would run into its deadline and say `timeout`.
  test('settles reason=dead when the session is gone, without waiting for the timeout', async () => {
    await recordedSession(name, at.env);
    const result = await wait({ sinceMtime: Date.now() });
    expect(result).toMatchObject({ stopped: false, reason: 'dead' });
  });

  // The pane is gone the instant the session is, so the only way 'dead' can carry
  // diagnostics is a view captured while it lived, without which a crashed worker
  // leaves nothing at all to read.
  test('hands over the last pane from while the worker was alive', async () => {
    await bareSession(name, at.env, ['bash', '-c', 'echo LAST-WORDS; exec sleep 600']);
    let killing: Promise<void> | undefined;
    const capturePane: typeof tmux.capturePane = async (...args) => {
      const pane = await tmux.capturePane(...args);
      if (pane.includes('LAST-WORDS')) killing ??= tmux.killSession(name);
      return pane;
    };
    const result = await wait({
      sinceMtime: Date.now(),
      deps: { tmux: { ...tmux, capturePane } },
    });
    await killing;
    expect(result.reason).toBe('dead');
    expect(result.paneSnapshot).toContain('LAST-WORDS');
  });
});

describe('waitFor — input (notification)', () => {
  const allow = { notification_type: 'permission_prompt', message: 'Allow Bash(ls)?' };
  // The worker took a prompt, and asked something after it.
  async function askedAfterSend(): Promise<void> {
    const sent = eventPath(name, 'sent', at.env);
    await writeFile(sent, '');
    const earlier = Date.now() / 1000 - 1;
    await utimes(sent, earlier, earlier);
    await notified(name, at.env, allow);
  }

  test('settles reason=input with the message when events/notification advances', async () => {
    await bareSession(name, at.env);
    const result = await midWait(() => notified(name, at.env, allow), { sinceMtime: Date.now() });
    expect(result).toMatchObject({ stopped: false, reason: 'input', inputReason: 'permission' });
    expect(result.message).toContain('Allow Bash');
  });

  test('does not settle input on an informational (auth_success) notification', async () => {
    await bareSession(name, at.env);
    const news = { notification_type: 'auth_success', message: 'login ok' };
    const result = await midWait(() => notified(name, at.env, news), {
      sinceMtime: Date.now(),
      condition: { timeout: 1_500 },
    });
    expect(result.reason).toBe('timeout');
  });

  // The worker can ask between the send and the wait, or between two waits of a
  // caller that waits in rounds. It is blocked on it either way.
  test('settles at once on a prompt raised before the wait began', async () => {
    await bareSession(name, at.env);
    await askedAfterSend();
    expect(await wait()).toMatchObject({ reason: 'input', inputReason: 'permission' });
    // Reported once: a wait right after it is waiting for what comes next.
    expect((await wait({ timeoutMs: 1_000 })).reason).toBe('timeout');
  });

  test('a wait that was called off leaves the prompt for the next one', async () => {
    await bareSession(name, at.env);
    await askedAfterSend();
    const call = new AbortController();
    // The caller leaves while the wait takes its picture of the prompt.
    const capturePane: typeof tmux.capturePane = async (...args) => {
      call.abort();
      return await tmux.capturePane(...args);
    };
    const first = await wait({ signal: call.signal, deps: { tmux: { ...tmux, capturePane } } });
    expect(first.reason).toBe('aborted');
    // Time in which the look that was left behind could still mark it as told.
    await Bun.sleep(300);
    expect((await wait()).reason).toBe('input');
  });
});

describe('waitFor — idle (no pane activity)', () => {
  test('settles reason=idle when the pane is static for idleTimeoutMs', async () => {
    await bareSession(name, at.env);
    const result = await wait({ sinceMtime: Date.now(), idleTimeoutMs: 800 });
    expect(result).toMatchObject({ stopped: false, reason: 'idle' });
  });

  test('does NOT settle idle while the pane keeps changing', async () => {
    const changing = 'while true; do echo $RANDOM; sleep 0.1; done';
    await bareSession(name, at.env, ['bash', '-c', changing]);
    const result = await wait({ condition: { timeout: 2_500 }, idleTimeoutMs: 800 });
    expect(result.reason).toBe('timeout');
  });
});

describe('waitFor — with no sinceMtime', () => {
  // `umbel send; umbel wait; umbel read` answered the second prompt with the
  // first one's reply: the stop of the turn before satisfied the wait.
  test('waits for the turn that is open', async () => {
    await spawnFake(at, { name, env: { FAKE_CLAUDE_DELAY: '1500' } });
    for (const prompt of ['first', 'second']) {
      await type(prompt);
      expect((await wait()).reason).toBe('stop');
      expect((await read({ name, env: at.env })).text).toContain(`Response to: ${prompt}`);
      // A minute passes, so the wait does not still look for this turn's answer.
      const past = Date.now() / 1000 - 60;
      await utimes(eventPath(name, 'stop', at.env), past, past);
    }
  });

  test('returns at once when no turn is open', async () => {
    await spawnFake(at, { name });
    await type('only');
    await wait();
    expect((await wait({ timeoutMs: 5_000 })).reason).toBe('stop');
  });
});

describe('waitFor: a name that changes hands', () => {
  test('the next worker of the name does not answer for the last', async () => {
    await bareSession(name, at.env);
    const result = await midWait(
      async () => {
        await tmux.killSession(name);
        await bareSession(name, at.env, ['bash'], { createdAt: Date.now() + 1 });
        await writeFile(eventPath(name, 'stop', at.env), '');
      },
      { sinceMtime: 1 },
    );
    expect(result.reason).toBe('dead');
    expect(result.message).toContain('another worker');
    expect(await readDead(name, at.env)).toBeNull();
  });

  test('a record that was purged during the wait stays gone', async () => {
    await bareSession(name, at.env);
    const result = await midWait(() => kill({ name, purge: true, env: at.env }), { sinceMtime: 1 });
    expect(result.reason).toBe('dead');
    expect(await fileExists(join(eventsDir(name, at.env), 'dead'))).toBe(false);
  });
});

// A provider's error line on the pane is no end of the turn by itself: the CLI may
// be trying again. What ends the wait is the CLI's own word that it gave up
// (test/e2e/wait.test.ts for claude, wait-failed-turn.test.ts for codex).
describe('waitFor: an error line on the pane does not end the wait', () => {
  test.each<[string, Partial<SpawnOpts>]>([
    [
      // codex shows the error of each try and stays still until the next one, longer
      // than any grace. Its transcript says when it has given up (umbel#164).
      'codex that is still retrying',
      {
        provider: 'codex',
        env: {
          FAKE_CODEX_RETRY_LINE:
            'unexpected status 404 Not Found: The model gpt-5.5 does not exist or you do not have access to it',
        },
      },
    ],
    [
      'claude that goes on after it',
      {
        env: { FAKE_CLAUDE_ERROR: '⏺ API Error: 529 overloaded', FAKE_CLAUDE_HANG_MS: '4000' },
      },
    ],
  ])('%s settles stop', async (_, worker) => {
    const { name } = await spawnFake(at, worker);
    const { sinceMtime } = await send({ name, prompt: 'go', env: at.env });
    const idle = { idleTimeoutMs: 120_000, timeoutMs: 60_000 };
    const result = await waitFor({ name, sinceMtime, env: at.env, ...idle });
    expect(result).toMatchObject({ stopped: true, reason: 'stop' });
  });
});
