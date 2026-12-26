import { describe, expect, test } from 'bun:test';
import { send } from '../../src/operations/send/send.ts';
import type { SpawnOpts } from '../../src/operations/spawn/spawn.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { spawnFake } from '../support/fakes.ts';

const at = bench();

// A provider's error line on the pane is no end of the turn by itself: the CLI may
// be trying again. What ends the wait is the CLI's own word that it gave up
// (test/e2e/refused-turn.test.ts for claude, wait-failed-turn.test.ts for codex).
describe('waitFor: an error line on the pane does not end the wait', () => {
  test.each<[string, Partial<SpawnOpts>]>([
    [
      // codex shows the error of each try and stays still until the next one, longer
      // than any grace. Its transcript says when it has given up (umbel#164).
      'codex that is still retrying',
      {
        provider: 'codex',
        env: {
          FAKE_CODEX_RETRY_LINE:
            'unexpected status 404 Not Found: The model gpt-5.5 does not exist or you do not have access to it',
        },
      },
    ],
    [
      'claude that goes on after it',
      {
        env: { FAKE_CLAUDE_ERROR: '⏺ API Error: 529 overloaded', FAKE_CLAUDE_HANG_MS: '4000' },
      },
    ],
  ])('%s settles stop', async (_, worker) => {
    const { name } = await spawnFake(at, worker);
    const { sinceMtime } = await send({ name, prompt: 'go', env: at.env });
    const idle = { idleTimeoutMs: 120_000, timeoutMs: 60_000 };
    const result = await waitFor({ name, sinceMtime, env: at.env, ...idle });
    expect(result).toMatchObject({ stopped: true, reason: 'stop' });
  });
});
