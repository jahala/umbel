import { describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execute } from '../../src/adapters/exec.ts';
import { socketFor } from '../../src/adapters/tmux.ts';
import { envExports } from '../../src/core/worker-env.ts';
import { bench } from '../support/bench.ts';
import { withEnv } from '../support/cli.ts';
import { linesOf, spawnFake } from '../support/fakes.ts';
import { until } from '../support/until.ts';

// ---------------------------------------------------------------------------
// umbel#93: no secret on any argv umbel creates, and only what a worker needs
// travels at all.
//
// spawn used to hand the whole environment to tmux as `new-session -e K=V`, so
// every value sat on the tmux client's argv, and on the server's for its whole
// life, since the server is forked from that client. A provider key leaked this
// way. These tests plant canaries and look for them everywhere.
// ---------------------------------------------------------------------------

const at = bench();
const name = 'worker';

const printed = async (argv: string[]): Promise<string> => (await execute(argv)).stdout;

// Every process's command line, as the process table shows it to anyone.
const allArgv = (): Promise<string> => printed(['ps', '-axww', '-o', 'args=']);

const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');

// What the worker received, from the fixture's probe: NAME=<sha256> or NAME=-.
// Read by hash so the value never lands in a file of its own.
async function probed(names: string[], spawn: (fake: Record<string, string>) => Promise<unknown>) {
  const probe = join(at.root, 'probe');
  await spawn({
    FAKE_CLAUDE_ENV_PROBE: probe,
    FAKE_CLAUDE_ENV_PROBE_NAMES: names.join(' '),
  });
  return Object.fromEntries((await linesOf(probe)).map((line) => line.split('=')));
}

describe('worker environment (umbel#93)', () => {
  test('a withheld canary goes nowhere, and a passed one reaches only the worker', async () => {
    const secret = (label: string): string => `${label}-${randomBytes(12).toString('hex')}`;
    const [withheld, passed] = [secret('withheld'), secret('passed')];
    const leaks = (text: string): boolean => text.includes(withheld) || text.includes(passed);

    // Sample every command line from before the spawn until after it, so the
    // short-lived tmux client that used to carry `-e K=V` cannot slip past.
    const seen: string[] = [];
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        seen.push(await allArgv());
        await Bun.sleep(25);
      }
    })();

    const worker = await withEnv({ UMBEL_CANARY_WITHHELD: withheld }, () =>
      probed(['UMBEL_CANARY_PASSED', 'UMBEL_CANARY_WITHHELD'], (env) =>
        spawnFake(at, { name, env, workerEnv: { UMBEL_CANARY_PASSED: passed } }),
      ),
    );
    const during = seen.length;
    await until('a sample taken with the worker up', () => seen.length > during + 1);
    sampling = false;
    await sampler;
    expect(leaks(seen.join('\n'))).toBe(false);

    // tmux reports its own environments: the server's global one, which every
    // pane starts from, and the session's, which `-e` used to fill.
    const socket = ['-L', socketFor(at.env)];
    const serverEnv = await printed(['tmux', ...socket, 'show-environment', '-g']);
    const sessionEnv = await printed([
      'tmux',
      ...socket,
      'show-environment',
      '-t',
      `umbel-${name}`,
    ]);
    expect(serverEnv.includes('PATH=')).toBe(true); // the listing is real, not empty
    expect([serverEnv, sessionEnv].map(leaks)).toEqual([false, false]);

    expect(worker).toEqual({ UMBEL_CANARY_PASSED: sha256(passed), UMBEL_CANARY_WITHHELD: '-' });

    const leaking: string[] = [];
    for (const entry of await readdir(at.root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      if (leaks(await readFile(file, 'utf8'))) leaking.push(file);
    }
    expect(leaking).toEqual([]);
  });
  // The launch wrapper runs in the environment it hands over, and set a variable of
  // its own over the worker's.
  test('a variable reaches the worker whatever its name', async () => {
    const names = ['buffer', 'child', 'trapped', 'name', 'status', 'signal', 'events'];
    const workerEnv = Object.fromEntries(names.map((n) => [n, `my ${n}`]));
    const worker = await probed(names, (env) => spawnFake(at, { name, env, workerEnv }));
    expect(worker).toEqual(Object.fromEntries(names.map((n) => [n, sha256(`my ${n}`)])));
  });
  test('the exports carry any value bash can hold, byte for byte', async () => {
    const values = {
      QUOTE: "it's a 'quoted' value",
      DOLLAR: 'costs $5 and `$(rm -rf /)` stays inert',
      NEWLINE: 'line one\nline two',
      BACKSLASH: 'C:\\path\\to\\file',
      UNICODE: 'ä ö ü 漢字 ✓',
      EMPTY: '',
    };
    const file = join(at.root, 'env');
    await writeFile(file, envExports(values), { mode: 0o600 });

    const names = Object.keys(values);
    const out = await printed([
      'bash',
      '-c',
      `. "$1"; for n in ${names.join(' ')}; do printf '%s\\0' "\${!n}"; done`,
      'bash',
      file,
    ]);
    expect(out.split('\0').slice(0, names.length)).toEqual(Object.values(values));
  });
});
