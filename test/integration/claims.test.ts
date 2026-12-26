import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropClaim, takeClaim, waitForClaim } from '../../src/adapters/state/claims.ts';

let env: Record<string, string>;
let root = '';
const name = 'worker';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'umbel-claims-'));
  env = { UMBEL_STATE: root };
});

afterEach(() => rm(root, { recursive: true, force: true }));

const claimFile = () => join(root, 'spawning', name);

async function leftBehind(content: string, ageMs = 0): Promise<void> {
  await mkdir(join(root, 'spawning'), { recursive: true });
  await writeFile(claimFile(), content);
  const at = (Date.now() - ageMs) / 1000;
  await utimes(claimFile(), at, at);
}

describe('a claim on a worker', () => {
  test('is held by one process at a time, and free again once released', async () => {
    const first = await takeClaim('spawning', name, env);
    expect(await takeClaim('spawning', name, env)).toBeUndefined();
    expect(await takeClaim('sending', name, env)).toBeDefined();

    await first?.release();
    expect(await takeClaim('spawning', name, env)).toBeDefined();
  });

  // A machine that ran out of disk or power in the middle left an empty file, and
  // no spawn could take that name again.
  test('one that names no process is free to take', async () => {
    await leftBehind('');
    expect(await takeClaim('spawning', name, env)).toBeDefined();
  });

  // Process ids are used again, so a claim whose process is gone can name one
  // that lives and has nothing to do with umbel.
  test('one that is older than any spawn takes is free to take', async () => {
    await leftBehind(`${process.pid} someone-else`, 60 * 60_000);
    expect(await takeClaim('spawning', name, env)).toBeDefined();
  });

  test('one that was dropped is no longer held, and letting go of it leaves the next alone', async () => {
    const first = await takeClaim('spawning', name, env);
    expect(await first?.held()).toBe(true);
    expect(await dropClaim('spawning', name, env)).toBe(true);
    expect(await first?.held()).toBe(false);

    const second = await takeClaim('spawning', name, env);
    await first?.release();
    expect(await second?.held()).toBe(true);
    expect(await readdir(join(root, 'spawning'))).toEqual([name]);
  });

  test('waiting for one ends when it is released, or at the limit', async () => {
    const first = await takeClaim('sending', name, env);
    expect(await waitForClaim('sending', name, 50, env)).toBeUndefined();
    const second = waitForClaim('sending', name, 30_000, env);
    await first?.release();
    expect(await (await second)?.held()).toBe(true);
  });
});
