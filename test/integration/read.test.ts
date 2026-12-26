import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { eventMtime, readEvent } from '../../src/adapters/state/index.ts';
import { ClaudeProvider } from '../../src/core/providers/claude.ts';
import { send } from '../../src/operations/send/send.ts';
import { TURN_END_SETTLE_MS } from '../../src/operations/transcript.ts';
import { read } from '../../src/operations/views/read.ts';
import type { WaitResult } from '../../src/operations/wait/result.ts';
import { DEADLINE_GRACE_MS, waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { spawnFake } from '../support/fakes.ts';
import { until } from '../support/until.ts';

// umbel#86: a stop means the worker's final message is readable in full.
//
// Real claude fires the Stop hook before it writes the turn's final message.
// Measured against the installed binary, the final text was missing when the
// hook fired in 12 of 13 turns, and in the six turns timed it landed 200-400ms
// later. A read taken at the stop sees the message before the last one.
// FAKE_CLAUDE_LATE_FINAL_MS reproduces that order.

const LATE_MS = 700;
const at = bench();
const name = 'worker';

const lateWorker = (lateMs = LATE_MS, fake: Record<string, string> = {}): Promise<unknown> =>
  spawnFake(at, { name, env: { FAKE_CLAUDE_LATE_FINAL_MS: String(lateMs), ...fake } });
const ask = async (prompt: string): Promise<number> =>
  (await send({ name, prompt, env: at.env })).sinceMtime;
const settled = (sinceMtime: number, timeoutMs = 30_000): Promise<WaitResult> =>
  waitFor({ name, sinceMtime, env: at.env, timeoutMs });
const answer = async (): Promise<string> => (await read({ name, env: at.env })).text;
// Watches the stop the way a conductor with its own loop does, without umbel's wait.
const stopAfter = (since: number): Promise<unknown> =>
  until('the stop hook', async () => (await eventMtime(name, 'stop', at.env)) > since);
// A plain read, with no waiting of its own: what a conductor that trusts the stop
// would see.
async function onDisk(): Promise<string> {
  const path = (await readEvent(name, 'transcript-path', at.env)).trim();
  return ClaudeProvider.parseTranscript(await readFile(path, 'utf8'));
}

describe('read at stop (umbel#86)', () => {
  test('wait reports stop only once the final message is on disk', async () => {
    await lateWorker();
    expect((await settled(await ask('close the loop'))).reason).toBe('stop');
    expect(await onDisk()).toBe('Response to: close the loop');
  });

  test('wait says so when the final message has not landed by the end of the window', async () => {
    // Lands long after the settle window, so the wait must give up and report
    // the stop with a warning instead of holding past the window.
    await lateWorker(TURN_END_SETTLE_MS * 4);
    const result = await settled(await ask('close the loop'));
    expect(result.reason).toBe('stop');
    expect(result.message).toMatch(/final message was not in the transcript/);
  });

  // The worker was done in time. Only its last words were still on their way.
  test('a stop that is being read out outranks the deadline', async () => {
    await lateWorker(DEADLINE_GRACE_MS + 1_500);
    await ask('close the loop');
    await stopAfter(0);
    expect((await settled(0, 100)).reason).toBe('stop');
    expect(await answer()).toBe('Response to: close the loop');
  });

  test('read taken the moment the stop lands returns the final message', async () => {
    await lateWorker();
    await stopAfter(await ask('close the loop'));
    expect(await answer()).toBe('Response to: close the loop');
  });

  // A turn answered without a tool has no assistant entry at all when its stop
  // lands, so the newest closing text on disk belongs to the turn before. Seen
  // on a real worker: read returned the previous turn's answer.
  describe('a second turn answered without a tool', () => {
    async function secondTurn(): Promise<number> {
      await lateWorker(LATE_MS, { FAKE_CLAUDE_LATE_NO_TOOL: '1' });
      expect((await settled(await ask('close the loop'))).reason).toBe('stop');
      return await ask('and again');
    }

    test('wait reports its stop only once its own final message is on disk', async () => {
      expect((await settled(await secondTurn())).reason).toBe('stop');
      expect(await onDisk()).toBe('Response to: and again');
    });

    test('read at the instant of its stop returns its own message', async () => {
      await stopAfter(await secondTurn());
      expect(await answer()).toBe('Response to: and again');
    });
  });
});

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
