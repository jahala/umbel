/**
 * jahala/umbel#118 end to end: a CLI a worker starts inherits UMBEL_STATE and
 * UMBEL_SESSION_ID, so its hook fires the worker's own stop. A real claude
 * worker running `opencode` by hand settled `wait` mid-turn this way.
 *
 * The fake worker fires a stop hook under another session's id in the middle of
 * its turn, then keeps working. Only the worker's own stop may settle `wait`,
 * and the nested one must leave events/stop, events/transcript-path and
 * events/log untouched. Identity is bound by the provider's start event; with
 * nothing bound, the old behaviour stands.
 */
import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readEvent } from '../../src/adapters/state/index.ts';
import { bench } from '../support/bench.ts';
import { type Run, turn, umbel } from '../support/cli.ts';
import { type FakeWorker, fakeEnv, spawnWorker } from '../support/fakes.ts';

const at = bench();

const OUTER_PROMPT = 'outer turn';

// One turn of a worker that starts another CLI, whose hook fires in the middle.
async function nestedTurn(
  fake: Record<string, string> = {},
): Promise<FakeWorker & { waited: Run }> {
  const nested = join(at.root, 'nested.jsonl');
  await writeFile(
    nested,
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"nested reply"}]}}',
  );
  const w = await spawnWorker(at, {
    fake: {
      FAKE_CLAUDE_NESTED_HOOK: join(at.state, 'hooks', 'stop.sh'),
      FAKE_CLAUDE_NESTED_TRANSCRIPT: nested,
      // Longer than read-at-stop's settle window: a stop taken mid-turn finds the
      // fake's partial entry and waits out the window before reading it, while the
      // outer turn is still running.
      FAKE_CLAUDE_POST_NESTED_MS: '6500',
      ...fake,
    },
  });
  return { ...w, waited: await turn(w.name, OUTER_PROMPT, w.env) };
}

describe('a CLI a worker starts must not fire the worker stop', () => {
  test('the nested stop is ignored; wait settles on the worker own stop', async () => {
    const { name, env, waited } = await nestedTurn();
    expect(waited.code).toBe(0);
    const payload = JSON.parse(waited.stdout) as { reason?: string; message?: string };
    expect(payload).toMatchObject({ reason: 'stop' });
    // The stop wait settled on carried the turn's final message.
    expect(payload.message).toBeUndefined();

    // The start event bound the worker's own id.
    expect(await readEvent(name, 'worker-session', at.env)).toBe(name);
    // The turn that settled wait is the outer one: its final message is on disk.
    const read = await umbel(['read', name], env);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain(`Response to: ${OUTER_PROMPT}`);
    // The nested payload carried its own transcript path; it never replaced ours.
    const transcriptPath = await readEvent(name, 'transcript-path', at.env);
    const own = fakeEnv('claude', at).FAKE_CLAUDE_JSONL_DIR ?? '';
    expect(transcriptPath.trim()).toBe(join(own, `${name}.jsonl`));
  });

  test('with nothing bound yet, the nested stop still counts (today behaviour)', async () => {
    const { waited } = await nestedTurn({ FAKE_CLAUDE_NO_START_EVENT: '1' });
    expect(waited.code).toBe(0);
    // The nested stop was counted: wait reports that the handback it saw was
    // not the worker's own final message.
    const payload = JSON.parse(waited.stdout) as { reason?: string; message?: string };
    expect(payload).toMatchObject({ reason: 'stop' });
    expect(payload.message).toContain('not in the transcript');
  });
});
