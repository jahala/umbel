import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { FIXTURES, linesOf, trySpawnWorker } from '../support/fakes.ts';

// Every codex worker shares one CODEX_HOME, and codex 0.154.0 brings its
// database there up to date as it starts. Of two that start together on a new
// home, or after an update, one finds the other halfway and exits with status 1.
// The text is what the real one printed on 25 December 2026.

const RACE = join(FIXTURES, 'startup/codex-0.154.0-migration-race.txt');
const at = bench();

async function spawnFailing(times: number, errorText: string) {
  const errorFile = join(at.root, 'error.txt');
  await writeFile(errorFile, errorText);
  const { worker, spawned } = await trySpawnWorker(at, {
    provider: 'codex',
    flags: ['--unattended'],
    fake: {
      FAKE_CODEX_START_ERROR: errorFile,
      FAKE_CODEX_START_FAILS: String(times),
      FAKE_CODEX_STARTUP: '0154',
    },
  });
  const starts = (await linesOf(join(at.state, 'codex-home/starts'))).length;
  return { ...worker, spawned, starts };
}

describe('umbel spawn when codex loses the race for its own database', () => {
  test('starts it again, and the worker answers', async () => {
    const w = await spawnFailing(1, await readFile(RACE, 'utf8'));

    expect(w.spawned.stderr).toBe('');
    expect(w.spawned.code).toBe(0);
    expect(w.starts).toBe(2);

    expect((await turn(w.name, 'hello', w.env)).code).toBe(0);
    expect((await umbel(['read', w.name], w.env)).stdout).toContain('Response to: hello');
  });

  test('gives up when it never starts, says what codex printed, and leaves nothing', async () => {
    const w = await spawnFailing(100, await readFile(RACE, 'utf8'));

    expect(w.spawned.code).not.toBe(0);
    expect(w.spawned.stderr).toContain('duplicate column name: thread_id');
    expect(w.starts).toBe(5);
    expect((await umbel(['status', '--json'], w.env)).stdout).not.toContain(w.name);
  });

  test('does not start it again for any other failure', async () => {
    const w = await spawnFailing(1, "error: unexpected argument '--nope' found\n");

    expect(w.spawned.code).not.toBe(0);
    expect(w.spawned.stderr).toContain("unexpected argument '--nope'");
    expect(w.starts).toBe(1);
  });
});
