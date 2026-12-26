import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';

// The idle net must measure stillness across every source umbel can see: the
// pane, the session's events directory and the transcript tree (for claude,
// the subagent transcripts beside the session's). A silent pane alone is not
// a wedged worker.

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

async function spawnFake(fakeEnv: Record<string, string>) {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-idle-sources-'));
  projectsDir = join(tmpDir, 'projects');
  const env = { UMBEL_STATE: tmpDir };
  const cwd = '/tmp';
  const { session } = await spawn({
    cwd,
    bin: join(import.meta.dir, '../fixtures/fake-claude.sh'),
    env: {
      ...env,
      ...fakeEnv,
      // Discovery resolves the cwd like claude does (/tmp → /private/tmp on macOS).
      FAKE_CLAUDE_JSONL_DIR: join(projectsDir, 'work'),
      FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
    },
  });
  CREATED.push(session.name);
  const { sinceMtime } = await send({ name: session.name, prompt: 'go', env });
  return { name: session.name, env, sinceMtime };
}

describe('waitFor — idle measured across pane, events and transcript tree', () => {
  test('a silent pane while a subagent transcript grows settles stop, not idle', async () => {
    const w = await spawnFake({ FAKE_CLAUDE_SUBAGENT_MS: '4000' });

    const result = await waitFor({
      name: w.name,
      sinceMtime: w.sinceMtime,
      idleTimeoutMs: 1500,
      env: w.env,
      timeoutMs: 15_000,
    });

    expect(result.reason).toBe('stop');
    expect(result.stopped).toBe(true);
  }, 20_000);

  test('a worker whose every source is still settles idle at the threshold', async () => {
    // Still for far longer than any wait here, so only the net can end it.
    const w = await spawnFake({ FAKE_CLAUDE_HANG_MS: '600000' });

    const startedAt = Date.now();
    const result = await waitFor({
      name: w.name,
      sinceMtime: w.sinceMtime,
      idleTimeoutMs: 1500,
      env: w.env,
      timeoutMs: 15_000,
    });
    const elapsed = Date.now() - startedAt;

    expect(result.reason).toBe('idle');
    expect(result.stopped).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(1500);
  }, 20_000);

  test('a pane that keeps printing through the turn settles stop', async () => {
    const w = await spawnFake({ FAKE_CLAUDE_PANE_MS: '4000' });

    const result = await waitFor({
      name: w.name,
      sinceMtime: w.sinceMtime,
      idleTimeoutMs: 1500,
      env: w.env,
      timeoutMs: 15_000,
    });

    expect(result.reason).toBe('stop');
    expect(result.stopped).toBe(true);
  }, 20_000);

  // A turn whose close outlasts the idle threshold: the moving source is the
  // only thing between the net and a wedged verdict, so it has to keep moving
  // through the close (umbel#130). Deliberately 2500 ms against 1500 ms, so a
  // source that stops early would settle idle on any machine, loaded or not.
  test('a silent pane with a subagent still writing through a slow close settles stop', async () => {
    const w = await spawnFake({ FAKE_CLAUDE_SUBAGENT_MS: '2000', FAKE_CLAUDE_DELAY: '2500' });

    const result = await waitFor({
      name: w.name,
      sinceMtime: w.sinceMtime,
      idleTimeoutMs: 1500,
      env: w.env,
      timeoutMs: 15_000,
    });

    expect(result.reason).toBe('stop');
    expect(result.stopped).toBe(true);
  }, 20_000);

  test('a pane that keeps printing through a slow close settles stop', async () => {
    const w = await spawnFake({ FAKE_CLAUDE_PANE_MS: '2000', FAKE_CLAUDE_DELAY: '2500' });

    const result = await waitFor({
      name: w.name,
      sinceMtime: w.sinceMtime,
      idleTimeoutMs: 1500,
      env: w.env,
      timeoutMs: 15_000,
    });

    expect(result.reason).toBe('stop');
    expect(result.stopped).toBe(true);
  }, 20_000);
});
