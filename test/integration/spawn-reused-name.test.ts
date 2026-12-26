import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paneState } from '../../src/adapters/tmux.ts';
import { UmbelUsageError } from '../../src/core/errors.ts';
import { kill } from '../../src/operations/cleanup/kill.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { read } from '../../src/operations/views/read.ts';
import { status } from '../../src/operations/views/status.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';

const FAKE_CODEX = join(import.meta.dir, '../fixtures/fake-codex.sh');
const FAKE_CLAUDE = join(import.meta.dir, '../fixtures/fake-claude.sh');

let root: string;
let env: Record<string, string>;
const name = 'reused';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'umbel-reuse-'));
  env = { UMBEL_STATE: join(root, 'state') };
});

afterEach(async () => {
  await kill({ name, env });
  await rm(root, { recursive: true, force: true });
});

describe('spawn under a name that was used before', () => {
  test('refuses a name whose worker is running, and leaves that worker alone', async () => {
    await spawn({ name, cwd: root, env, bin: FAKE_CLAUDE });
    const running = await paneState(name, env);

    await expect(spawn({ name, cwd: root, env, bin: FAKE_CLAUDE })).rejects.toThrow(
      UmbelUsageError,
    );

    expect(await paneState(name, env)).toEqual(running);
    expect((await status({ name, env }))[0]?.alive).toBe(true);
  }, 30_000);

  test('a killed worker leaves nothing its successor could be mistaken for', async () => {
    const turn = async (prompt: string): Promise<string> => {
      const { sinceMtime } = await send({ name, prompt, env });
      const result = await waitFor({ name, sinceMtime, env, idleTimeoutMs: 6000 });
      expect(result.reason).toBe('stop');
      return (await read({ name, env })).text;
    };
    await spawn({ name, cwd: root, env, provider: 'codex', bin: FAKE_CODEX });
    expect(await turn('first worker')).toContain('first worker');
    await kill({ name, env });

    await spawn({ name, cwd: root, env, provider: 'codex', bin: FAKE_CODEX });
    const [fresh] = await status({ name, env });
    expect(fresh?.dead).toBeUndefined();
    expect(fresh?.state).toBe('alive');
    expect(await turn('second worker')).toContain('second worker');
  }, 60_000);

  test('of two spawns racing for it, one gets a running worker and the other is refused', async () => {
    const settled = await Promise.allSettled(
      [0, 1].map(() => spawn({ name, cwd: root, env, provider: 'codex', bin: FAKE_CODEX })),
    );
    expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
    const [worker] = await status({ name, env });
    expect(worker?.alive).toBe(true);
    const { sinceMtime } = await send({ name, prompt: 'still here', env });
    expect((await waitFor({ name, sinceMtime, env, timeoutMs: 30_000 })).reason).toBe('stop');
  });

  test('a spawn that was killed while starting does not hold its name', async () => {
    const killed = Bun.spawn(['true']);
    await killed.exited;
    await mkdir(join(env.UMBEL_STATE ?? '', 'spawning'), { recursive: true });
    await writeFile(join(env.UMBEL_STATE ?? '', 'spawning', name), `${killed.pid}`);
    await spawn({ name, cwd: root, env, bin: FAKE_CLAUDE });
    expect((await status({ name, env }))[0]?.alive).toBe(true);
    expect(await readdir(join(env.UMBEL_STATE ?? '', 'spawning'))).toEqual([]);
  });
});
