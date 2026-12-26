import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import * as state from '../../src/adapters/state/index.ts';
import { readDead, sessionDir } from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import {
  capturePane,
  killSession,
  newSession,
  type PaneState,
  paneState,
} from '../../src/adapters/tmux.ts';
import type { Env } from '../../src/core/env.ts';
import { SessionNotCreatedError } from '../../src/core/errors.ts';
import { kill } from '../../src/operations/cleanup/kill.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { status } from '../../src/operations/views/status.ts';
import type { WaitResult } from '../../src/operations/wait/result.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { fakeOpts, spawnFake } from '../support/fakes.ts';
import { bareSession } from '../support/session.ts';
import { hasSession, listSessions } from '../support/tmux.ts';
import { until } from '../support/until.ts';

/**
 * A worker that dies mid-turn leaves its evidence (jahala/umbel#73).
 *
 * The pane outlives the process, so the death is read rather than inferred:
 * `wait` settles `dead` carrying the exit status as a value, a message naming
 * it, and the pane's final screen captured from the dead pane — not the
 * throttled sample `wait` keeps while the worker is alive, which is at most a
 * couple of seconds behind and so misses the dying breath. The same three
 * things go to `events/dead`, so the session directory is the post-mortem, and
 * `status` and `ls` name the status instead of saying only `dead`.
 *
 * A death by signal is the same class: the 2026-09-08 incident was workers
 * killed by another agent. tmux records no exit status for one, so the status
 * has to be read as a signal rather than parsed into a number.
 */
const at = bench();
const name = 'worker';
// Far enough into the turn that `wait` has taken — and let go stale — the pane
// sample it keeps while the worker is alive (refreshed every 2s), so a snapshot
// holding the dying line can only have come from the dead pane.
const DIE_MS = 3000;

// Gives a worker a prompt, and waits out the death it dies partway through the turn.
// No hook fires, so only the pane records what happened.
async function deathOf(fake: Record<string, string>): Promise<WaitResult> {
  const { env } = at;
  await spawnFake(at, { name, env: { FAKE_CLAUDE_DIE_MS: String(DIE_MS), ...fake } });
  const { sinceMtime } = await send({ name, prompt: 'go', env });
  return await waitFor({ name, sinceMtime, env, timeoutMs: 30_000 });
}

const printed = async (...args: string[]): Promise<string> =>
  (await umbelHere(args, at.env)).stdout;

describe('waitFor — a death is settled with what was observed', () => {
  test('carries the exit status and the dead pane, and writes events/dead', async () => {
    const before = Date.now();
    const result = await deathOf({ FAKE_CLAUDE_EXIT_CODE: '3' });

    expect(result.reason).toBe('dead');
    expect(result.stopped).toBe(false);
    // The exit status reaches the caller as a value, not only as prose.
    expect(result.exitCode).toBe(3);
    expect(result.message).toMatch(/\b3\b/);

    // Exact: the screen the dead pane still holds. The sample kept from while
    // the worker was alive predates the dying line.
    expect(result.paneSnapshot).toContain('dying now');
    expect((result.paneSnapshot ?? '').trimEnd()).toBe((await capturePane(name, 30)).trimEnd());

    const dead = await readDead(name, at.env);
    expect(dead?.exitCode).toBe(3);
    expect(dead?.paneSnapshot).toContain('dying now');
    expect(dead?.at).toBeGreaterThanOrEqual(before);
    expect(dead?.at).toBeLessThanOrEqual(Date.now());
  });

  test('status and ls name the exit status', async () => {
    const result = await deathOf({ FAKE_CLAUDE_EXIT_CODE: '42' });
    expect(result.reason).toBe('dead');

    const [entry] = await status({ name, env: at.env });
    expect(entry?.alive).toBe(false);
    expect(entry?.dead?.exitCode).toBe(42);

    expect(await printed('status', name)).toContain('dead (exit 42)');
    expect(await printed('ls', '--all')).toContain('dead (exit 42)');
  });

  test('a worker killed by a signal is dead by that signal, with no exit status', async () => {
    const result = await deathOf({ FAKE_CLAUDE_DIE_SIGNAL: 'TERM' });

    expect(result.reason).toBe('dead');
    expect(result.exitCode).toBeUndefined();
    expect(result.message).toContain('SIGTERM');
    expect(result.paneSnapshot).toContain('dying now');

    const dead = await readDead(name, at.env);
    expect(dead?.exitCode).toBeUndefined();
    expect(dead?.paneSnapshot).toContain('dying now');

    // Nothing to parse into a number, so nothing may print as one.
    const listed = await printed('ls', '--all');
    expect(listed).toContain('dead');
    expect(listed).not.toContain('NaN');
  });
});

/**
 * The exit record is umbel's own (jahala/umbel#73, #91).
 *
 * On ubuntu's tmux 3.4 a dead pane reported neither the status nor the signal
 * of the fake's deaths, while macOS tmux 3.6b reported both. So the record
 * cannot come from tmux: umbel launches the worker through its own wrapper,
 * which writes `events/exit` at the moment the process ends. The dead path,
 * `kill`'s tombstone and `status` read that record first and tmux only as a
 * fallback.
 *
 * The ubuntu semantics are reproduced on any machine: the tmux dep is the real
 * adapter, except that a dead pane reports neither exitCode nor signal. Every
 * worker below is a real fake in a real tmux pane.
 */
// tmux as ubuntu's 3.4 answered: the pane is dead, and how it died is not said.
const tmuxRecordingNothing = {
  ...tmux,
  paneState: async (name: string, env: Env = {}): Promise<tmux.PaneState> => {
    const pane = await tmux.paneState(name, env);
    if (!pane.dead) return pane;
    const { exitCode: _exitCode, signal: _signal, ...rest } = pane;
    return rest;
  },
};
const deps = { tmux: tmuxRecordingNothing };

// Has a worker begin a turn it dies in.
async function dieMidTurn(fake: Record<string, string>): Promise<{ name: string; since: number }> {
  const { name } = await spawnFake(at, { env: { FAKE_CLAUDE_DIE_MS: '1000', ...fake }, deps });
  const { sinceMtime } = await send({ name, prompt: 'go', env: at.env, deps });
  return { name, since: sinceMtime };
}

const waitOn = ({ name, since }: { name: string; since: number }) =>
  waitFor({ name, sinceMtime: since, env: at.env, timeoutMs: 30_000, deps });

describe('events/exit — the wrapper records how the worker ended', () => {
  test('an exit status is recorded and read as such when tmux records nothing', async () => {
    const worker = await dieMidTurn({ FAKE_CLAUDE_EXIT_CODE: '3' });
    const { name } = worker;
    const result = await waitOn(worker);

    expect(result.reason).toBe('dead');
    expect(result.exitCode).toBe(3);
    expect(result.message).toBe('process exited 3');
    expect(result.paneSnapshot).toContain('dying now');

    expect(await state.readExit(name, at.env)).toEqual({ exitCode: 3 });

    expect((await state.readDead(name, at.env))?.exitCode).toBe(3);

    const [entry] = await status({ name, env: at.env, deps });
    expect(entry?.alive).toBe(false);
    expect(entry?.dead?.exitCode).toBe(3);
  });

  test('a death by SIGTERM is recorded by name, with no exit status', async () => {
    const worker = await dieMidTurn({ FAKE_CLAUDE_DIE_SIGNAL: 'TERM' });
    const { name } = worker;
    const result = await waitOn(worker);

    expect(result.reason).toBe('dead');
    expect(result.exitCode).toBeUndefined();
    expect(result.message).toBe('killed by SIGTERM');

    expect(await state.readExit(name, at.env)).toEqual({ signal: 'SIGTERM' });

    expect((await state.readDead(name, at.env))?.exitCode).toBeUndefined();

    const [entry] = await status({ name, env: at.env, deps });
    expect(entry?.alive).toBe(false);
    expect(entry?.dead?.exitCode).toBeUndefined();
  });
});

describe('status and kill read the record for a death nobody waited on', () => {
  test('status names the exit and the tombstone carries it', async () => {
    const { name } = await dieMidTurn({ FAKE_CLAUDE_EXIT_CODE: '3' });
    await until('the pane is dead', async () => (await tmux.paneState(name, at.env)).dead);
    const [entry] = await status({ name, env: at.env, deps });
    expect(entry?.alive).toBe(false);
    expect(entry?.dead?.exitCode).toBe(3);

    await kill({ name, env: at.env, deps });
    const dead = await state.readDead(name, at.env);
    expect(dead?.by).toBe('kill');
    expect(dead?.exitCode).toBe(3);
  });

  test('kill of a live worker still writes the tombstone', async () => {
    const { name } = await spawnFake(at, { deps });

    const before = Date.now();
    await kill({ name, env: at.env, deps });

    expect(await hasSession(name, at.env)).toBe(false);
    const dead = await state.readDead(name, at.env);
    expect(dead?.by).toBe('kill');
    expect(dead?.at).toBeGreaterThanOrEqual(before);
    expect(dead?.paneSnapshot).toContain('fake-claude ready');
  });
});

/**
 * The pane outlives the process (jahala/umbel#73).
 *
 * tmux reaps a session the moment its last pane's process exits, so a worker
 * that died took its screen and its exit status with it: `capture` said no
 * server was running and the only record of the death was whatever a wait had
 * sampled while it still lived. With `remain-on-exit` the pane stays, holding
 * the exact final screen and `#{pane_dead_status}`.
 *
 * That moves liveness: `has-session` is now true for a worker whose process is
 * gone, so a probe that reads it reports a corpse as alive. `spawn`'s startup
 * check and `wait`'s liveness probe read `paneState` instead — a session that
 * exists with a dead pane is dead.
 */
const start = (script: string): Promise<void> =>
  newSession({ name, cwd: at.cwd, cmd: ['sh', '-c', script] });

// tmux marks the pane dead a moment after the process exits.
const deadPane = (): Promise<PaneState> =>
  until('tmux marks the pane dead', async () => {
    const pane = await paneState(name);
    return pane.dead ? pane : undefined;
  });

describe('paneState — a pane outlives its process', () => {
  test('keeps the session, the final screen and the exit status, until it is killed', async () => {
    await start('echo hi; exit 3');
    expect(await deadPane()).toEqual({ exists: true, dead: true, exitCode: 3 });
    // The whole point of the remains: the session is still there to read from.
    expect(await hasSession(name)).toBe(true);
    expect(await capturePane(name, 50)).toContain('hi');

    await killSession(name);
    expect(await hasSession(name)).toBe(false);
  });

  test('a running worker is not dead and has no exit status', async () => {
    await start('exec sleep 600');
    const pane = await paneState(name);
    expect(pane).toMatchObject({ exists: true, dead: false });
    expect(pane.exitCode).toBeUndefined();
  });

  // tmux 3.6 answers `display-message -p -t <unknown>` with an empty string and
  // exit 0 rather than an error, so a paneState that trusted the exit status
  // would report a session that never existed as alive.
  test('a session that was never created does not exist', async () => {
    expect((await paneState(name)).exists).toBe(false);
  });
});

describe("waitFor — liveness reads the worker's pane", () => {
  test('settles dead once the process exits, while the session remains', async () => {
    await bareSession(name, at.env, ['sh', '-c', 'echo bye; exit 3']);
    await deadPane();
    // The premise this test exists for: the session outlives the worker, so
    // `has-session` says alive and only the pane tells the truth.
    expect(await hasSession(name)).toBe(true);

    // Settled by the liveness probe: the deadline underneath it says `timeout`.
    const result = await waitFor({ name, sinceMtime: Date.now(), env: at.env, timeoutMs: 30_000 });

    expect(result.reason).toBe('dead');
    expect(result.stopped).toBe(false);
  });
});

describe('spawn — the startup check reads the pane', () => {
  test('refuses a worker that exited at startup, naming its exit status', async () => {
    const caught = await spawn(
      fakeOpts(at, { name, env: { FAKE_CLAUDE_EXIT_AT_START: '3' } }),
    ).catch((err: unknown) => err);

    expect(caught).toBeInstanceOf(SessionNotCreatedError);
    // The exit status is the whole diagnosis, so it reaches the caller as a
    // value and not only as prose.
    expect((caught as SessionNotCreatedError).exitCode).toBe(3);
    expect((caught as Error).message).toMatch(/\b3\b/);

    // A failed spawn still unwinds: no remains on the socket, no state on disk.
    expect(await listSessions()).toEqual([]);
    expect(existsSync(sessionDir(name, at.env))).toBe(false);
  });
});
