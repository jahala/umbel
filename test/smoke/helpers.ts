import { afterAll, beforeAll, describe } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../../src/core/env.ts';

// ---------------------------------------------------------------------------
// The smoke suite runs real CLIs on real accounts, so it only runs when asked
// ---------------------------------------------------------------------------

export function smokeDescribe(provider: string, name: string, body: () => void): void {
  if (process.env.UMBEL_SMOKE !== '1') {
    describe.skip(`[smoke] skipped (UMBEL_SMOKE != 1): ${name}`, body);
  } else if (Bun.which(provider) === null) {
    describe.skip(`[smoke] skipped (${provider} binary not found): ${name}`, body);
  } else {
    describe(name, body);
  }
}

// ---------------------------------------------------------------------------
// Bench: a state root and a working directory that go with the describe
// ---------------------------------------------------------------------------

const MAIN = new URL('../../src/main.ts', import.meta.url).pathname;

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Bench {
  // Where the workers work, and where umbel keeps its state.
  cwd: string;
  env: Env;
  umbel(args: string[], stdin?: string): Promise<RunResult>;
}

// `ownDirs` are variables that name a folder, each pointed at an empty one here
// so that the worker meets no state of the person running the suite.
export function bench(ownDirs: readonly string[] = []): Bench {
  let root = '';
  const self: Bench = {
    cwd: '',
    env: {},
    async umbel(args, stdin) {
      const proc = Bun.spawn(['bun', 'run', MAIN, ...args], {
        stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, ...self.env },
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout, stderr };
    },
  };

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'umbel-smoke-')));
    self.cwd = join(root, 'work');
    self.env = {
      ...Object.fromEntries(ownDirs.map((name) => [name, join(root, name)])),
      UMBEL_STATE: join(root, 'state'),
    };
    await mkdir(self.cwd);
  });

  afterAll(async () => {
    const { stdout } = await self.umbel(['ls', '--json']);
    const names = (JSON.parse(stdout) as Array<{ name: string }>).map((s) => s.name);
    if (names.length > 0) await self.umbel(['kill', ...names]);
    await rm(root, { recursive: true, force: true });
  }, 30_000);

  return self;
}
