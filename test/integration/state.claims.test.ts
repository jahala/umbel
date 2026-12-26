import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dropClaim, takeClaim, waitForClaim } from '../../src/adapters/state/claims.ts';
import { bench } from '../support/bench.ts';

const at = bench();
const name = 'worker';
const claimFile = () => join(at.state, 'spawning', name);

async function leftBehind(content: string, ageMs = 0): Promise<void> {
  await mkdir(join(at.state, 'spawning'), { recursive: true });
  await writeFile(claimFile(), content);
  const written = (Date.now() - ageMs) / 1000;
  await utimes(claimFile(), written, written);
}

describe('a claim on a worker', () => {
  test('is held by one process at a time, and free again once released', async () => {
    const first = await takeClaim('spawning', name, at.env);
    expect(await takeClaim('spawning', name, at.env)).toBeUndefined();
    expect(await takeClaim('sending', name, at.env)).toBeDefined();

    await first?.release();
    expect(await takeClaim('spawning', name, at.env)).toBeDefined();
  });

  // A machine that ran out of disk or power in the middle left an empty file, and
  // no spawn could take that name again.
  test('one that names no process is free to take', async () => {
    await leftBehind('');
    expect(await takeClaim('spawning', name, at.env)).toBeDefined();
  });

  // Process ids are used again, so a claim whose process is gone can name one
  // that lives and has nothing to do with umbel.
  test('one that is older than any spawn takes is free to take', async () => {
    await leftBehind(`${process.pid} someone-else`, 60 * 60_000);
    expect(await takeClaim('spawning', name, at.env)).toBeDefined();
  });

  test('one that was dropped is no longer held, and letting go of it leaves the next alone', async () => {
    const first = await takeClaim('spawning', name, at.env);
    expect(await first?.held()).toBe(true);
    expect(await dropClaim('spawning', name, at.env)).toBe(true);
    expect(await first?.held()).toBe(false);

    const second = await takeClaim('spawning', name, at.env);
    await first?.release();
    expect(await second?.held()).toBe(true);
    expect(await readdir(join(at.state, 'spawning'))).toEqual([name]);
  });

  test('waiting for one ends when it is released, or at the limit', async () => {
    const first = await takeClaim('sending', name, at.env);
    expect(await waitForClaim('sending', name, 50, at.env)).toBeUndefined();
    const second = waitForClaim('sending', name, 30_000, at.env);
    await first?.release();
    expect(await (await second)?.held()).toBe(true);
  });
});
