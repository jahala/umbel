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
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { sessionDir } from '../../src/adapters/state/index.ts';
import {
  capturePane,
  killSession,
  newSession,
  type PaneState,
  paneState,
} from '../../src/adapters/tmux.ts';
import { SessionNotCreatedError } from '../../src/core/errors.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { fakeOpts } from '../support/fakes.ts';
import { bareSession } from '../support/session.ts';
import { hasSession, listSessions } from '../support/tmux.ts';
import { until } from '../support/until.ts';

const at = bench();
const name = 'worker';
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
