import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { installBinary } from '../../scripts/build.ts';
import { execute } from '../../src/adapters/exec.ts';
import { bench } from '../support/bench.ts';

// installBinary must land an EXECUTABLE file via an atomic, fresh-inode replace,
// and re-installing OVER an existing binary must still yield a runnable file.
// (Replacing a code-signed binary in place on macOS invalidates the kernel's
// cached signature → the new file gets `Killed: 9`. That OS behaviour isn't
// portably testable; the runtime self-check in `build.ts --install` is the
// on-machine guard. These tests prove the mechanism: install lands a runnable
// executable, and the overwrite path stays runnable.)

const at = bench();

async function fakeBin(dir: string, word: string): Promise<string> {
  const path = join(dir, `src-${word}`);
  await writeFile(path, `#!/usr/bin/env bash\necho ${word}\n`, { mode: 0o755 });
  return path;
}

const runs = async (bin: string) => {
  const { stdout, code } = await execute([bin]);
  return { out: stdout.trim(), code };
};

describe('installBinary', () => {
  test('lands a runnable executable, creating the bin dir', async () => {
    const dir = at.root;
    const dest = join(dir, 'bin', 'umbel'); // nested dir must be created
    await installBinary(await fakeBin(dir, 'ok'), dest);
    expect(await runs(dest)).toEqual({ out: 'ok', code: 0 });
  });

  test('re-installing over an existing binary stays runnable (fresh inode, not in-place)', async () => {
    const dir = at.root;
    const dest = join(dir, 'bin', 'umbel');
    await installBinary(await fakeBin(dir, 'v1'), dest);
    await installBinary(await fakeBin(dir, 'v2'), dest); // overwrite — the macOS-kill scenario
    expect(await runs(dest)).toEqual({ out: 'v2', code: 0 });
  });
});
