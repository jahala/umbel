import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paneState } from '../../src/adapters/tmux.ts';
import { UmbelUsageError } from '../../src/core/errors.ts';
import { kill } from '../../src/operations/cleanup/kill.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { read } from '../../src/operations/views/read.ts';
import { status } from '../../src/operations/views/status.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { fakeOpts, spawnFake } from '../support/fakes.ts';
import { endedPid } from '../support/procs.ts';

const at = bench();
const name = 'reused';

async function answerTo(prompt: string): Promise<string> {
  const { sinceMtime } = await send({ name, prompt, env: at.env });
  const result = await waitFor({ name, sinceMtime, env: at.env, timeoutMs: 30_000 });
  expect(result.reason).toBe('stop');
  return (await read({ name, env: at.env })).text;
}

describe('spawn under a name that was used before', () => {
  test('refuses a name whose worker is running, and leaves that worker alone', async () => {
    await spawnFake(at, { name });
    const running = await paneState(name);

    await expect(spawn(fakeOpts(at, { name }))).rejects.toThrow(UmbelUsageError);

    expect(await paneState(name)).toEqual(running);
    expect((await status({ name, env: at.env }))[0]?.alive).toBe(true);
  });

  test('a killed worker leaves nothing its successor could be mistaken for', async () => {
    await spawnFake(at, { name, provider: 'codex' });
    expect(await answerTo('first worker')).toContain('first worker');
    await kill({ name, env: at.env });

    await spawnFake(at, { name, provider: 'codex' });
    const [fresh] = await status({ name, env: at.env });
    expect(fresh?.dead).toBeUndefined();
    expect(fresh?.state).toBe('alive');
    expect(await answerTo('second worker')).toContain('second worker');
  });

  test('of two spawns racing for it, one gets a running worker and the other is refused', async () => {
    const settled = await Promise.allSettled(
      [0, 1].map(() => spawnFake(at, { name, provider: 'codex' })),
    );
    expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await status({ name, env: at.env }))[0]?.alive).toBe(true);
    expect(await answerTo('still here')).toContain('still here');
  });

  test('a spawn that was killed while starting does not hold its name', async () => {
    const spawning = join(at.state, 'spawning');
    await mkdir(spawning, { recursive: true });
    await writeFile(join(spawning, name), `${await endedPid()}`);
    await spawnFake(at, { name });
    expect((await status({ name, env: at.env }))[0]?.alive).toBe(true);
    expect(await readdir(spawning)).toEqual([]);
  });
});
