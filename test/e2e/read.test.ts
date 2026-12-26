import { describe, expect, test } from 'bun:test';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { spawnWorker } from '../support/fakes.ts';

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

// umbel#78: a conductor that pays for a turn can record its cost from a result
// it already reads. wait at stop and read --json both carry the turn's token
// usage, taken from the transcript read the verb already performs.

interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  model?: string;
}

const RECORDED_USAGE = {
  input_tokens: 123,
  output_tokens: 45,
  cache_read_input_tokens: 678,
  cache_creation_input_tokens: 9,
};

const EXPECTED_USAGE: Usage = {
  inputTokens: 123,
  outputTokens: 45,
  cacheReadTokens: 678,
  cacheWriteTokens: 9,
  model: 'fake-model',
};

describe('token usage of a finished turn', () => {
  test('wait at stop and read --json both carry the usage the worker recorded', async () => {
    const { name, env } = await spawnWorker(at, {
      fake: {
        FAKE_CLAUDE_USAGE: JSON.stringify(RECORDED_USAGE),
        FAKE_CLAUDE_MODEL: 'fake-model',
      },
    });
    const waited = await turn(name, 'hello', env);
    expect(waited.code).toBe(0);
    const waitPayload = JSON.parse(waited.stdout) as { reason: string; usage?: Usage };
    expect(waitPayload.reason).toBe('stop');
    expect(waitPayload.usage).toEqual(EXPECTED_USAGE);

    // read takes the same usage from the same transcript, so the two verbs
    // cannot disagree about what the turn cost.
    const read = await umbel(['read', name, '--json'], env);
    expect(read.code).toBe(0);
    const readPayload = JSON.parse(read.stdout) as { text: string; usage?: Usage };
    expect(readPayload.text).toContain('Response to: hello');
    expect(readPayload.usage).toEqual(EXPECTED_USAGE);
  });
});
