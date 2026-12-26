/**
 * Socket isolation.
 *
 * umbel used to put every worker on the default tmux socket, alongside the
 * user's own sessions and every other agent's. Anything that reaps that server
 * — a stray `tmux kill-server`, a user tidying up, another agent's cleanup —
 * takes the whole fleet with it, silently: a vanished session leaves no pane
 * and no log, and is indistinguishable from a worker that died on its own.
 *
 * The socket is derived from the state root, so a worker set is only visible to
 * umbel invocations sharing that root. Tests, which use a temp UMBEL_STATE, are
 * therefore isolated from real workers by construction rather than by care.
 */
import { describe, expect, test } from 'bun:test';
import { execute } from '../../src/adapters/exec.ts';
import { newSession, socketFor } from '../../src/adapters/tmux.ts';
import type { Env } from '../../src/core/env.ts';
import { bench } from '../support/bench.ts';
import { socketOf } from '../support/test-run.ts';
import { hasSession, listSessions } from '../support/tmux.ts';

const at = bench();
const name = 'isolated';
const live = (env: Env): Promise<void> =>
  newSession({ name, cwd: at.cwd, cmd: ['sleep', '600'] }, env);
// A server of this run, which the run ends with the rest of its own.
const socket = (suffix: string): Env => ({
  UMBEL_TMUX_SOCKET: `${socketOf(process.pid)}-${suffix}`,
});

// Socket NAMING is a pure function and is unit-tested below. These exercise the
// runtime consequence — that a session on one socket genuinely cannot be seen
// from another — with explicit socket names, because the whole test run is
// pinned to a single socket by test/setup.ts and would otherwise agree with
// itself no matter what the derivation did.
describe('tmux socket isolation', () => {
  test('a session on one socket is invisible from another', async () => {
    const [a, b] = [socket('iso-a'), socket('iso-b')];
    await live(a);
    expect(await hasSession(name, a)).toBe(true);
    expect(await hasSession(name, b)).toBe(false);
    expect(await listSessions(b)).not.toContain(name);
  });

  describe('socketFor — derivation', () => {
    // An empty name is no override. The pinned one would short-circuit derivation by
    // design, and make every assertion below vacuously true.
    const socketOn = (UMBEL_STATE?: string): string =>
      socketFor({ UMBEL_STATE, UMBEL_TMUX_SOCKET: '' });
    test('different state roots derive different sockets, and one root the same', () => {
      expect(socketOn('/tmp/root-a')).toBe(socketOn('/tmp/root-a'));
      expect(socketOn('/tmp/root-a')).not.toBe(socketOn('/tmp/root-b'));
    });

    test('never the default socket, whatever the root', () => {
      for (const root of ['/tmp/a', undefined]) expect(socketOn(root)).toMatch(/^umbel-/);
    });
    test('an explicit socket overrides derivation', () => {
      const env = { UMBEL_STATE: '/tmp/root-a', UMBEL_TMUX_SOCKET: 'chosen' };
      expect(socketFor(env)).toBe('chosen');
    });
  });
  // The guarantee that actually matters: a `tmux kill-server` by the user, or
  // by anything else on the default socket, cannot reach an umbel worker.
  test('umbel workers do not appear on the default tmux socket', async () => {
    await live(at.env);
    expect(await hasSession(name)).toBe(true);
    // Read the default socket directly, not through the adapter.
    const { stdout } = await execute(['tmux', 'list-sessions', '-F', '#{session_name}']);
    expect(stdout).not.toContain(name);
  });

  test('two roots sharing an explicit socket can see each other', async () => {
    await live({ UMBEL_STATE: '/tmp/root-a', ...socket('shared') });
    expect(await hasSession(name, { UMBEL_STATE: '/tmp/root-b', ...socket('shared') })).toBe(true);
  });
});
