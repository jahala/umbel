import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';
import { ClaudeProvider } from '../../src/core/providers/claude.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { TURN_END_SETTLE_MS } from '../../src/operations/transcript.ts';
import { read } from '../../src/operations/views/read.ts';
import { DEADLINE_GRACE_MS, waitFor } from '../../src/operations/wait/wait.ts';

// ---------------------------------------------------------------------------
// umbel#86: a stop means the worker's final message is readable in full.
//
// Real claude fires the Stop hook before it writes the turn's final message.
// Measured against the installed binary, the final text was missing when the
// hook fired in 12 of 13 turns, and in the six turns timed it landed 200-400ms
// later. A read taken at the stop sees the message before the last one.
// FAKE_CLAUDE_LATE_FINAL_MS reproduces that order.
// ---------------------------------------------------------------------------

const RUN_ID = randomBytes(4).toString('hex');
const LATE_MS = 700;
const PROMPT = 'close the loop';
const FINAL = `Response to: ${PROMPT}`;

let tmpDir = '';
let projectsDir = '';
const CREATED: string[] = [];

afterEach(async () => {
  await Promise.all(CREATED.splice(0).map((n) => killSession(n).catch(() => undefined)));
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
    projectsDir = '';
  }
});

async function lateWorker(
  suffix: string,
  lateMs = LATE_MS,
  fixtureEnv: Record<string, string> = {},
): Promise<{ name: string; env: Record<string, string> }> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-read-at-stop-'));
  projectsDir = join(tmpDir, 'projects');
  const env = { UMBEL_STATE: tmpDir };
  const name = `t${RUN_ID}${suffix}`;
  await spawn({
    name,
    cwd: '/tmp',
    bin: join(import.meta.dir, '../fixtures/fake-claude.sh'),
    env: {
      ...env,
      FAKE_CLAUDE_JSONL_DIR: join(projectsDir, '-tmp'),
      FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
      FAKE_CLAUDE_LATE_FINAL_MS: String(lateMs),
      ...fixtureEnv,
    },
  });
  CREATED.push(name);
  return { name, env };
}

function eventsFile(name: string, file: string): string {
  return join(tmpDir, 'sessions', name, 'events', file);
}

async function mtimeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
}

describe('read at stop (umbel#86)', () => {
  test('wait reports stop only once the final message is on disk', async () => {
    const { name, env } = await lateWorker('w');
    const { sinceMtime } = await send({ name, prompt: PROMPT, env });

    const result = await waitFor({ name, sinceMtime, env, timeoutMs: 15_000 });
    expect(result.reason).toBe('stop');

    // A plain read, with no waiting of its own: what a conductor that trusts
    // the stop would see.
    const path = (await readFile(eventsFile(name, 'transcript-path'), 'utf8')).trim();
    expect(ClaudeProvider.parseTranscript(await readFile(path, 'utf8'))).toBe(FINAL);
  }, 30_000);

  test('wait says so when the final message has not landed by the end of the window', async () => {
    // Lands long after the settle window, so the wait must give up and report
    // the stop with a warning instead of holding past the window.
    const { name, env } = await lateWorker('g', TURN_END_SETTLE_MS * 4);
    const { sinceMtime } = await send({ name, prompt: PROMPT, env });

    const started = Date.now();
    const result = await waitFor({ name, sinceMtime, env, timeoutMs: 60_000 });
    const held = Date.now() - started;

    expect(result.reason).toBe('stop');
    expect(result.message).toMatch(/final message was not in the transcript/);
    expect(held).toBeLessThan(TURN_END_SETTLE_MS + 2_000);
  }, 60_000);

  // The worker was done in time. Only its last words were still on their way.
  test('a stop that is being read out outranks the deadline', async () => {
    const { name, env } = await lateWorker('d', DEADLINE_GRACE_MS + 1_500);
    await send({ name, prompt: PROMPT, env });
    const by = Date.now() + 15_000;
    while ((await mtimeOf(eventsFile(name, 'stop'))) === 0 && Date.now() < by) await Bun.sleep(20);

    const result = await waitFor({ name, sinceMtime: 0, env, timeoutMs: 100 });

    expect(result.reason).toBe('stop');
    expect((await read({ name, env })).text).toBe(FINAL);
  }, 30_000);

  test('read taken the moment the stop lands returns the final message', async () => {
    const { name, env } = await lateWorker('r');
    const stopFile = eventsFile(name, 'stop');
    const before = await mtimeOf(stopFile);
    await send({ name, prompt: PROMPT, env });

    // Watch the stop the way a conductor with its own loop does, then read at
    // once, without umbel's wait.
    const deadline = Date.now() + 15_000;
    while ((await mtimeOf(stopFile)) <= before && Date.now() < deadline) await Bun.sleep(20);

    const { text } = await read({ name, env });
    expect(text).toBe(FINAL);
  }, 30_000);

  // A turn answered without a tool has no assistant entry at all when its stop
  // lands, so the newest closing text on disk belongs to the turn before. Seen
  // on a real worker: read returned the previous turn's answer.
  describe('a second turn answered without a tool', () => {
    const SECOND = 'and again';

    async function secondTurn(
      suffix: string,
    ): Promise<{ name: string; env: Record<string, string>; sinceMtime: number }> {
      const worker = await lateWorker(suffix, LATE_MS, { FAKE_CLAUDE_LATE_NO_TOOL: '1' });
      const first = await send({ name: worker.name, prompt: PROMPT, env: worker.env });
      const settled = await waitFor({
        name: worker.name,
        sinceMtime: first.sinceMtime,
        env: worker.env,
        timeoutMs: 15_000,
      });
      expect(settled.reason).toBe('stop');
      const { sinceMtime } = await send({ name: worker.name, prompt: SECOND, env: worker.env });
      return { ...worker, sinceMtime };
    }

    test('wait reports its stop only once its own final message is on disk', async () => {
      const { name, env, sinceMtime } = await secondTurn('w2');
      const result = await waitFor({ name, sinceMtime, env, timeoutMs: 15_000 });
      expect(result.reason).toBe('stop');

      const path = (await readFile(eventsFile(name, 'transcript-path'), 'utf8')).trim();
      expect(ClaudeProvider.parseTranscript(await readFile(path, 'utf8'))).toBe(
        `Response to: ${SECOND}`,
      );
    }, 45_000);

    test('read at the instant of its stop returns its own message', async () => {
      const worker = await lateWorker('r2', LATE_MS, { FAKE_CLAUDE_LATE_NO_TOOL: '1' });
      const first = await send({ name: worker.name, prompt: PROMPT, env: worker.env });
      await waitFor({
        name: worker.name,
        sinceMtime: first.sinceMtime,
        env: worker.env,
        timeoutMs: 15_000,
      });

      const stopFile = eventsFile(worker.name, 'stop');
      const before = await mtimeOf(stopFile);
      await send({ name: worker.name, prompt: SECOND, env: worker.env });
      const deadline = Date.now() + 15_000;
      while ((await mtimeOf(stopFile)) <= before && Date.now() < deadline) await Bun.sleep(20);

      const { text } = await read({ name: worker.name, env: worker.env });
      expect(text).toBe(`Response to: ${SECOND}`);
    }, 45_000);
  });
});
