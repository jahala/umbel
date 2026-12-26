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
import { describe, expect, test } from 'bun:test';
import * as state from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import type { Env } from '../../src/core/env.ts';
import { kill } from '../../src/operations/cleanup/kill.ts';
import { send } from '../../src/operations/send/send.ts';
import { status } from '../../src/operations/views/status.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { spawnFake } from '../support/fakes.ts';
import { hasSession } from '../support/tmux.ts';
import { until } from '../support/until.ts';

const at = bench();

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
