import { beforeEach, expect, test } from 'bun:test';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paneState } from '../../src/adapters/tmux.ts';
import { bench } from '../support/bench.ts';
import { startUmbel, umbel } from '../support/cli.ts';
import { until } from '../support/until.ts';

// umbel#205: spawn starts the worker, then watches it for up to 30 s. One that was
// killed in between left a worker running that no list showed, and only someone
// who still knew its name could end it. SIGKILL stands for every way to go, since
// no program can catch it.

const at = bench();
const name = 'cut';

beforeEach(async () => {
  // A CLI that never shows its ready screen, so spawn is still watching.
  const bin = join(at.root, 'never-ready.sh');
  await writeFile(bin, '#!/bin/sh\nwhile read -r _; do :; done\n', { mode: 0o755 });

  const spawn = startUmbel(['spawn', '--name', name, '--cwd', at.cwd], {
    ...at.env,
    UMBEL_CLAUDE_BIN: bin,
  });
  await until('the worker is there', async () => {
    expect(spawn.exitCode).toBeNull();
    return (await paneState(name, at.env)).exists;
  });
  spawn.kill('SIGKILL');
  await spawn.exited;
});

test('the worker of an interrupted spawn is listed, as one that is still starting', async () => {
  const listed = JSON.parse((await umbel(['ls', '--json'], at.env)).stdout);
  expect(listed).toMatchObject([{ name, alive: true, state: 'starting', cwd: at.cwd }]);

  const named = await umbel(['status', name], at.env);
  expect(named.code).toBe(0);
  expect(named.stdout).toContain('starting');
});

test('it takes no prompt, since nobody saw its CLI come up', async () => {
  const sent = await umbel(['send', name, 'hello'], at.env);
  expect(sent.code).toBe(2);
  expect(sent.stderr).toContain('not finished starting');
});

test('kill finds it by selector, and leaves no claim on the name', async () => {
  const killed = await umbel(['kill', '--prefix', name], at.env);
  expect(killed.stdout).toContain(`killed ${name}`);
  expect((await paneState(name, at.env)).exists).toBe(false);
  expect(await readdir(join(at.state, 'spawning'))).toEqual([]);
});
