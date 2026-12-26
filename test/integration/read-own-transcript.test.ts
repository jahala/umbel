import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { readEvent } from '../../src/adapters/state/index.ts';
import { send } from '../../src/operations/send/send.ts';
import { read } from '../../src/operations/views/read.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { spawnFake } from '../support/fakes.ts';
import { until } from '../support/until.ts';

const at = bench();

// A read names the worker's own transcript, never another worker's.
//
// claude keeps every session started in one directory in one project folder.
// A read that took the newest file in that
// folder returned A's answer for `read B` while B was still working (seen on
// Claude Code 2.1.335 in the cloud).
describe('read of a worker that shares its cwd with another', () => {
  test('returns the worker its own transcript while another one is newer', async () => {
    const { env } = at;
    // B starts first and is still working when it is read: its turn hangs, so
    // no stop ever names its transcript.
    await spawnFake(at, { name: 'b', env: { FAKE_CLAUDE_HANG_MS: '600000' } });

    // A starts in the same cwd and finishes a turn, so its transcript is the
    // newest file in the project folder.
    await spawnFake(at, { name: 'a' });
    const { sinceMtime } = await send({ name: 'a', prompt: 'answer for A', env });
    const waited = await waitFor({ name: 'a', sinceMtime, env, timeoutMs: 30_000 });
    expect(waited.reason).toBe('stop');

    await send({ name: 'b', prompt: 'question for B', env });
    expect((await read({ name: 'b', env })).text).not.toContain('answer for A');

    // The turn starts a moment before its prompt is on disk.
    const transcript = (await readEvent('b', 'transcript-path', env)).trim();
    await until('the question in the transcript of B', async () =>
      (await readFile(transcript, 'utf8')).includes('question for B'),
    );
  });
});
