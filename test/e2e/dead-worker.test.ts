/**
 * The post-mortem a dead worker leaves, read the way a caller reads it
 * (jahala/umbel#73): through the CLI, one verb per subprocess, nothing shared
 * in memory between the death and the questions asked about it.
 *
 * The worker completes a turn — so the hook records the transcript path and the
 * log — and then dies with status 3 partway through the next. `wait --json`
 * settles that as data: exit 125, the reason, the exit status, a message naming
 * it, and the pane's final screen. `capture`, `logs` and `read` keep answering
 * afterwards. `kill` leaves the directory with `events/dead`, `kill --purge`
 * takes it away, and `prune` sweeps what a plain `kill` left.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readDead, sessionDir } from '../../src/adapters/state/index.ts';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { spawnWorker } from '../support/fakes.ts';

const at = bench();

// It completes a turn, and dies in the one that says so, far enough in that the
// sample `wait` takes of the living pane every 2 s is stale by then: a snapshot
// with the dying line can only have come from the dead pane.
const mortal = {
  FAKE_CLAUDE_DIE_MS: '3000',
  FAKE_CLAUDE_DIE_ON: 'die',
  FAKE_CLAUDE_EXIT_CODE: '3',
};

describe('a dead worker answers for itself through the CLI', () => {
  test('wait --json reports the death; capture, logs and read keep answering', async () => {
    const { name, env } = await spawnWorker(at, { fake: mortal });
    // One turn completed, so the hook has written the transcript path and the
    // log that the post-mortem reads back.
    const alive = await turn(name, 'hello', env);
    expect(alive.code).toBe(0);
    expect(JSON.parse(alive.stdout)).toMatchObject({ reason: 'stop' });

    // The turn it dies in. No hook fires; the pane is the only witness.
    const dead = await turn(name, 'now die', env);
    expect(dead.code).toBe(125);
    const payload = JSON.parse(dead.stdout) as {
      reason: string;
      exitCode?: number;
      message?: string;
      paneSnapshot?: string;
    };
    expect(payload.reason).toBe('dead');
    expect(payload.exitCode).toBe(3);
    expect(payload.message).toMatch(/\b3\b/);
    // The screen at the moment of death, not the sample taken while it ran.
    expect(typeof payload.paneSnapshot).toBe('string');
    expect(payload.paneSnapshot ?? '').toContain('dying now');

    // The three questions a post-mortem asks next, all still answered.
    const captured = await umbel(['capture', name], env);
    expect(captured.code).toBe(0);
    expect(captured.stdout).toContain('dying now');

    const logs = await umbel(['logs', name], env);
    expect(logs.code).toBe(0);
    expect(logs.stdout.trim()).not.toBe('');

    const read = await umbel(['read', name], env);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain('Response to: hello');
  });

  test('kill leaves the tombstone, --purge removes it', async () => {
    const { name, env } = await spawnWorker(at, { fake: mortal });
    expect((await turn(name, 'hello', env)).code).toBe(0);
    expect((await turn(name, 'now die', env)).code).toBe(125);

    const killed = await umbel(['kill', name], env);
    expect(killed.code).toBe(0);

    // The directory is the record: it stays, and it says how the worker went.
    expect(existsSync(sessionDir(name, at.env))).toBe(true);
    const event = await readDead(name, at.env);
    expect(event?.exitCode).toBe(3);
    expect(event?.paneSnapshot).toContain('dying now');

    // The pane is gone with the session, so the record stands in for it.
    const captured = await umbel(['capture', name], env);
    expect(captured.code).toBe(0);
    expect(captured.stdout).toContain('dying now');

    // Still readable out of the kept directory.
    const read = await umbel(['read', name], env);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain('Response to: hello');

    const purged = await umbel(['kill', name, '--purge'], env);
    expect(purged.code).toBe(0);
    expect(existsSync(sessionDir(name, at.env))).toBe(false);
    expect((await umbel(['ls'], env)).stdout).not.toContain(name);
  });

  test('prune sweeps what a plain kill left behind', async () => {
    const { name, env } = await spawnWorker(at);
    expect((await umbel(['kill', name], env)).code).toBe(0);
    expect(existsSync(sessionDir(name, at.env))).toBe(true);

    const pruned = await umbel(['prune'], env);
    expect(pruned.code).toBe(0);
    expect(pruned.stdout).toContain(`removed ${name}`);
    expect(pruned.stdout).toContain('1 removed');
    expect(existsSync(sessionDir(name, at.env))).toBe(false);
  });
});
