import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fsState from '../../src/adapters/state/index.ts';
import { killSession } from '../../src/adapters/tmux.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { read } from '../../src/operations/views/read.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';

// ---------------------------------------------------------------------------
// A read names the worker's own transcript, never another worker's.
//
// claude keeps every session started in one directory in one project folder.
// A read that took the newest file in that
// folder returned A's answer for `read B` while B was still working (seen on
// Claude Code 2.1.335 in the cloud).
// ---------------------------------------------------------------------------

const RUN_ID = randomBytes(4).toString('hex');
const FAKE_CLAUDE = join(import.meta.dir, '../fixtures/fake-claude.sh');

let tmpDir = '';
const CREATED: string[] = [];

afterEach(async () => {
  const env = { UMBEL_STATE: tmpDir };
  await Promise.all(CREATED.splice(0).map((n) => killSession(n, env).catch(() => undefined)));
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
  }
});

describe('read of a worker that shares its cwd with another', () => {
  test('returns the worker its own transcript while another one is newer', async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'umbel-read-own-'));
    const env = { UMBEL_STATE: tmpDir };
    const cwd = join(realpathSync(tmpDir), 'work');
    await mkdir(cwd, { recursive: true });
    const projectsDir = join(tmpDir, 'projects');
    const fakeEnv = {
      FAKE_CLAUDE_JSONL_DIR: join(projectsDir, 'work'),
      FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
    };

    // B starts first and is still working when it is read: its turn hangs, so
    // no stop ever names its transcript.
    const b = `b${RUN_ID}`;
    await spawn({
      name: b,
      cwd,
      bin: FAKE_CLAUDE,
      env: { ...env, ...fakeEnv, FAKE_CLAUDE_HANG_MS: '30000' },
    });
    CREATED.push(b);

    // A starts in the same cwd and finishes a turn, so its transcript is the
    // newest file in the project folder.
    const a = `a${RUN_ID}`;
    await spawn({ name: a, cwd, bin: FAKE_CLAUDE, env: { ...env, ...fakeEnv } });
    CREATED.push(a);
    const sentA = await send({ name: a, prompt: 'answer for A', env });
    const waited = await waitFor({
      name: a,
      sinceMtime: sentA.sinceMtime,
      env,
      timeoutMs: 15_000,
    });
    expect(waited.reason).toBe('stop');

    await send({ name: b, prompt: 'question for B', env });

    const { text } = await read({ name: b, env });

    expect(text).not.toContain('answer for A');
    // The turn starts a moment before its prompt is on disk.
    const transcript = (await fsState.readEvent(b, 'transcript-path', env)).trim();
    let content = '';
    for (let i = 0; i < 200 && !content.includes('question for B'); i++) {
      await Bun.sleep(50);
      content = await readFile(transcript, 'utf8');
    }
    expect(content).toContain('question for B');
  }, 60_000);
});
