import { describe, expect, test } from 'bun:test';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { spawnWorker } from '../support/fakes.ts';

// umbel#78: a conductor that pays for a turn can record its cost from a result
// it already reads. wait at stop and read --json both carry the turn's token
// usage, taken from the transcript read the verb already performs.

const at = bench();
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
