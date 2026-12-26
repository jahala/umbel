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
import { describe, expect, test } from 'bun:test';
import { readDead } from '../../src/adapters/state/index.ts';
import { capturePane } from '../../src/adapters/tmux.ts';
import { send } from '../../src/operations/send/send.ts';
import { status } from '../../src/operations/views/status.ts';
import type { WaitResult } from '../../src/operations/wait/result.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { spawnFake } from '../support/fakes.ts';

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
