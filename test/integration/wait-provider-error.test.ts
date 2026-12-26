import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';

// A provider's error line on the pane is no end of the turn by itself: the CLI may
// be trying again. What ends the wait is the CLI's own word that it gave up
// (test/e2e/refused-turn.test.ts for claude, wait-failed-turn.test.ts for codex).

const IDLE_MS = 120_000;
const TIMEOUT_MS = 60_000;

const CODEX_404 =
  'unexpected status 404 Not Found: The model gpt-5.5 does not exist or you do not have access to it';
const CLAUDE_529 = '⏺ API Error: 529 overloaded';

const DIRS: string[] = [];
const CREATED: string[] = [];

afterEach(async () => {
  await Promise.all(CREATED.splice(0).map((n) => killSession(n).catch(() => undefined)));
  await Promise.all(DIRS.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  DIRS.push(dir);
  return dir;
}

async function codexWorker(fakeEnv: Record<string, string>) {
  const state = await tmp('umbel-provider-error-codex-');
  const userCodex = await tmp('umbel-provider-error-codex-home-');
  const cwd = await tmp('umbel-provider-error-codex-cwd-');
  await writeFile(join(userCodex, 'auth.json'), '{"OPENAI_API_KEY":"fake"}');
  await writeFile(join(userCodex, 'config.toml'), 'model = "fake-model"\n');
  const env = { UMBEL_STATE: state, CODEX_HOME: userCodex };
  const { session } = await spawn({
    cwd,
    provider: 'codex',
    bin: join(import.meta.dir, '../fixtures/fake-codex.sh'),
    env: {
      ...env,
      FAKE_CODEX_JSONL_DIR: cwd,
      ...fakeEnv,
    },
  });
  CREATED.push(session.name);
  const { sinceMtime } = await send({ name: session.name, prompt: 'go', env });
  return { name: session.name, env, sinceMtime };
}

async function claudeWorker(fakeEnv: Record<string, string>) {
  const state = await tmp('umbel-provider-error-claude-');
  const env = { UMBEL_STATE: state };
  const { session } = await spawn({
    cwd: state,
    bin: join(import.meta.dir, '../fixtures/fake-claude.sh'),
    env: {
      ...env,
      FAKE_CLAUDE_JSONL_DIR: join(state, 'projects'),
      FAKE_CLAUDE_HOOK: join(state, 'hooks', 'stop.sh'),
      ...fakeEnv,
    },
  });
  CREATED.push(session.name);
  const { sinceMtime } = await send({ name: session.name, prompt: 'go', env });
  return { name: session.name, env, sinceMtime };
}

function waitOn(w: { name: string; env: Record<string, string>; sinceMtime: number }) {
  return waitFor({
    name: w.name,
    sinceMtime: w.sinceMtime,
    idleTimeoutMs: IDLE_MS,
    env: w.env,
    timeoutMs: TIMEOUT_MS,
  });
}

describe('waitFor: an error line on the pane does not end the wait', () => {
  // codex shows the error of each try and stays still until the next one, longer
  // than any grace. Its transcript says when it has given up (umbel#164).
  test('an error codex is still retrying does not end the wait', async () => {
    const w = await codexWorker({ FAKE_CODEX_RETRY_LINE: CODEX_404 });

    const result = await waitOn(w);

    expect(result.reason).toBe('stop');
    expect(result.stopped).toBe(true);
  }, 90_000);

  test('claude that shows an API error and goes on settles stop', async () => {
    const w = await claudeWorker({ FAKE_CLAUDE_ERROR: CLAUDE_529, FAKE_CLAUDE_HANG_MS: '4000' });

    const result = await waitOn(w);

    expect(result.reason).toBe('stop');
    expect(result.stopped).toBe(true);
  }, 90_000);
});
