import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fsState from '../../src/adapters/fs-state.ts';
import * as jsonlAdapter from '../../src/adapters/jsonl.ts';
import { killSession } from '../../src/adapters/tmux.ts';
import { ClaudeProvider } from '../../src/core/providers/claude.ts';
import { resolveTranscriptContent } from '../../src/operations/resolve-transcript.ts';
import { send } from '../../src/operations/send.ts';
import { spawn } from '../../src/operations/spawn.ts';
import { waitFor } from '../../src/operations/wait.ts';

// ---------------------------------------------------------------------------
// A read names the worker's own transcript, never another worker's.
//
// claude keeps every session started in one directory in one project folder.
// Before its first stop a worker has no hooked transcript path, and the read
// used to take the newest file in that folder. With two workers in one cwd,
// that file can be the other worker's: `read B` returned A's answer while B
// was still working (seen on Claude Code 2.1.335 in the cloud).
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
    const deps = {
      jsonl: {
        ...jsonlAdapter,
        discoverSessionJsonl: (o: Parameters<typeof jsonlAdapter.discoverSessionJsonl>[0]) =>
          jsonlAdapter.discoverSessionJsonl({ ...o, projectsRoot: projectsDir }),
      },
    };
    const fakeEnv = {
      FAKE_CLAUDE_JSONL_DIR: join(projectsDir, jsonlAdapter.encodeCwd(cwd)),
      FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
    };

    // B starts first and is still working when it is read: its turn hangs, so
    // no stop ever names its transcript.
    const b = `b${RUN_ID}`;
    await spawn({
      name: b,
      cwd,
      claudeBin: FAKE_CLAUDE,
      env: { ...env, ...fakeEnv, FAKE_CLAUDE_HANG_MS: '30000' },
      deps,
    });
    CREATED.push(b);

    // A starts in the same cwd and finishes a turn, so its transcript is the
    // newest file in the project folder.
    const a = `a${RUN_ID}`;
    await spawn({ name: a, cwd, claudeBin: FAKE_CLAUDE, env: { ...env, ...fakeEnv }, deps });
    CREATED.push(a);
    const sentA = await send({ name: a, prompt: 'answer for A', env });
    const waited = await waitFor({
      name: a,
      sinceMtime: sentA.sinceMtime,
      env,
      defaultTimeoutMs: 15_000,
    });
    expect(waited.reason).toBe('stop');

    await send({ name: b, prompt: 'question for B', env });

    const metaB = await fsState.readMeta(b, env);
    const content = await resolveTranscriptContent({
      name: b,
      cwd: metaB.cwd,
      sinceMs: metaB.createdAt,
      provider: ClaudeProvider,
      env,
      deps,
    });

    expect(content).not.toContain('answer for A');
    expect(content).toContain('question for B');
    expect(ClaudeProvider.parseTranscript(content)).not.toContain('Response to: answer for A');
  }, 60_000);
});
