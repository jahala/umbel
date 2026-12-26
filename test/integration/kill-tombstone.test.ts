/**
 * `kill` leaves a tombstone (jahala/umbel#73).
 *
 * The callers that kill a worker are the ones that most need its record: a
 * conductor kills on failure, and on 2026-09-08 that erased the only account of
 * why two codex workers died. So `kill` reads the pane while it is still there,
 * writes `events/dead` with how the session ended, and keeps the directory.
 * `--purge` is the opt-out for callers that want the space back.
 *
 * What survives is what a post-mortem asks for: `capture` answers from the pane
 * while it remains and from the record once the pane is gone, and `logs`,
 * `actions` and `read` keep answering out of the kept directory, as `status
 * <name>` always has (umbel#65).
 *
 * Driven through the CLI face, because `--purge` is part of the contract and the
 * answers a post-mortem reads are the ones printed.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readDead, sessionDir } from '../../src/adapters/state/index.ts';
import type { WaitReason } from '../../src/core/wait-reasons.ts';
import { send } from '../../src/operations/send/send.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { spawnFake } from '../support/fakes.ts';
import { hasSession } from '../support/tmux.ts';

const at = bench();
const name = 'worker';
const cli = (...args: string[]) => umbelHere(args, at.env);

// A worker whose one turn ended this way.
async function workedTo(reason: WaitReason, fake: Record<string, string> = {}): Promise<void> {
  await spawnFake(at, { name, env: fake });
  const { sinceMtime } = await send({ name, prompt: 'hello', env: at.env });
  const result = await waitFor({ name, sinceMtime, env: at.env, timeoutMs: 30_000 });
  expect(result.reason).toBe(reason);
}

// No hook fires, so `wait` finds the dead pane and writes the record that the kill
// must not throw away.
const diedMidTurn = () =>
  workedTo('dead', { FAKE_CLAUDE_DIE_MS: '1500', FAKE_CLAUDE_EXIT_CODE: '3' });

describe('kill — the session directory is a tombstone', () => {
  test('records how a live worker ended, with the pane read before teardown', async () => {
    await spawnFake(at, { name });

    const before = Date.now();
    expect((await cli('kill', name)).code).toBe(0);

    expect(await hasSession(name)).toBe(false);
    expect(existsSync(join(sessionDir(name, at.env), 'meta.json'))).toBe(true);

    const dead = await readDead(name, at.env);
    expect(dead?.by).toBe('kill');
    expect(dead?.at).toBeGreaterThanOrEqual(before);
    expect(dead?.at).toBeLessThanOrEqual(Date.now());
    // The pane was read while the session still stood: afterwards there is
    // nothing to read.
    expect(dead?.paneSnapshot).toContain('fake-claude ready');
  });

  test('--purge removes the session directory', async () => {
    await spawnFake(at, { name });
    expect((await cli('kill', name, '--purge')).code).toBe(0);
    expect(await hasSession(name)).toBe(false);
    expect(existsSync(sessionDir(name, at.env))).toBe(false);
  });

  test('keeps what wait already observed and adds who did the killing', async () => {
    await diedMidTurn();
    expect((await cli('kill', name)).code).toBe(0);

    const dead = await readDead(name, at.env);
    expect(dead?.by).toBe('kill');
    // The exit status and the dying screen are the worker's, not the kill's;
    // the kill only adds its own hand to the record.
    expect(dead?.exitCode).toBe(3);
    expect(dead?.paneSnapshot).toContain('dying now');
  });
});

describe('capture — a dead worker still shows its last screen', () => {
  test('from the pane while it remains, from events/dead once it is gone', async () => {
    await diedMidTurn();
    expect(await cli('capture', name)).toMatchObject({
      code: 0,
      stdout: expect.stringContaining('dying now'),
    });

    expect((await cli('kill', name)).code).toBe(0);

    // The answer is a record, not a live pane, and says which.
    expect(await cli('capture', name)).toMatchObject({
      code: 0,
      stdout: expect.stringContaining('dying now'),
      stderr: expect.stringContaining('events/dead'),
    });
  });
});

describe('a killed session still answers for the turn it did', () => {
  test('logs, actions, read and status all answer after the kill', async () => {
    await workedTo('stop');
    expect((await cli('kill', name)).code).toBe(0);

    const answers = async (verb: string): Promise<string> => {
      const { code, stdout } = await cli(verb, name);
      expect(code).toBe(0);
      return stdout;
    };
    const listed = await answers('status');
    expect(listed).toContain(name);
    expect(listed).toContain('dead');
    // stop.sh appends "<nanosecond timestamp> stop" per end-of-turn.
    expect((await answers('logs')).trim()).toMatch(/^\d+ stop$/m);
    expect(await answers('actions')).toContain('Response to: hello');
    expect(await answers('read')).toContain('Response to: hello');
  });
});
