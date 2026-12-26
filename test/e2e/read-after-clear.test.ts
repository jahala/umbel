/**
 * jahala/umbel#141 end to end: read can return the old transcript after a
 * worker's /clear.
 *
 * claude's /clear continues the worker in a new session: a new id, a new
 * transcript file, and a Stop hook carrying the new path. A path cached in
 * meta.json by an earlier read must not outrank that newer record. The fake
 * switches transcript file mid-session exactly as the real binary did on
 * 2.1.308: the new session binds through its SessionStart hook, and every later turn
 * lands in the new file.
 */
import { describe, expect, test } from 'bun:test';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { spawnWorker } from '../support/fakes.ts';

const at = bench();

describe('read after a worker /clear', () => {
  test('follows the worker into the transcript its newer hook names', async () => {
    const { name, env } = await spawnWorker(at, {
      fake: { FAKE_CLAUDE_CLEAR_SESSION_ID: 'cleared-session' },
    });
    expect((await turn(name, 'first', env)).code).toBe(0);
    const first = await umbel(['read', name], env);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('Response to: first');

    // /clear is a command to the CLI, not a prompt: it begins no turn, so send
    // does not wait for one, and reports success.
    const cleared = await umbel(['send', name, '/clear'], env);
    expect(cleared.stderr).toBe('');
    expect(cleared.code).toBe(0);

    expect((await turn(name, 'second', env)).code).toBe(0);
    const second = await umbel(['read', name], env);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain('Response to: second');
    expect(second.stdout).not.toContain('first');
  });
});
