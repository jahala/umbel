import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { FIXTURES, spawnWorker } from '../support/fakes.ts';

// codex fires no hook for a turn its provider refused, so a wait held to its
// deadline and then said nothing of the usage limit it had met. The transcript
// says it, and the CLI must: exit 122 with codex's own line, at once, and
// nothing of it once the next turn has gone well.

const at = bench();
const LIMIT = join(FIXTURES, 'error/codex-0.154-limit-rollout.jsonl');

test('a turn codex refused ends the wait with its reason, and the next turn is its own', async () => {
  const { name, env } = await spawnWorker(at, {
    provider: 'codex',
    fake: { FAKE_CODEX_FAILED_TURN: LIMIT },
  });

  const refused = await turn(name, 'one', env);
  expect(refused.code).toBe(122);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    reason: 'provider-error',
    message: expect.stringMatching(
      /You've hit your usage limit\.[\s\S]*try again at Dec 25th, 2026 12:37 AM/,
    ),
  });
  // Its turn is over, so it is not busy.
  const listed = await umbel(['status', '--json', name], env);
  expect(JSON.parse(listed.stdout)).toMatchObject([{ state: 'idle' }]);

  const answered = await turn(name, 'two', env);
  expect(answered.code).toBe(0);
  expect(JSON.parse(answered.stdout)).toMatchObject({ reason: 'stop' });
  expect((await umbel(['read', name], env)).stdout).toContain('Response to: two');
});
