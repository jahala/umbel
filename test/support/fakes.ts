import { expect } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Session } from '../../src/core/session.ts';
import { type SpawnOpts, spawn } from '../../src/operations/spawn/spawn.ts';
import type { Bench } from './bench.ts';
import { type Run, umbel } from './cli.ts';

export const FIXTURES = join(import.meta.dir, '../fixtures');

export const FAKE = {
  claude: join(FIXTURES, 'fake-claude.sh'),
  codex: join(FIXTURES, 'fake-codex.sh'),
  gemini: join(FIXTURES, 'fake-gemini.sh'),
  opencode: join(FIXTURES, 'fake-opencode.sh'),
  agy: join(FIXTURES, 'fake-agy.sh'),
};
export type FakeCli = keyof typeof FAKE;

// What a fake has to be told to work on a bench: where its transcripts go, and for
// claude the hooks that a fake cannot find in the settings it is started with.
export function fakeEnv(cli: FakeCli, at: Pick<Bench, 'root' | 'state'>): Record<string, string> {
  const transcripts = join(at.root, 'transcripts');
  const hook = (script: string): string => join(at.state, 'hooks', script);
  return {
    claude: {
      FAKE_CLAUDE_JSONL_DIR: transcripts,
      FAKE_CLAUDE_HOOK: hook('stop.sh'),
      FAKE_CLAUDE_NOTIFY_HOOK: hook('notify.sh'),
    },
    codex: { FAKE_CODEX_JSONL_DIR: transcripts },
    gemini: { FAKE_GEMINI_TRANSCRIPT_DIR: transcripts },
    opencode: {
      FAKE_OPENCODE_EXPORT_FILE: join(at.root, 'export.json'),
      FAKE_OPENCODE_FINAL_AFTER_MS: '50',
    },
    agy: {},
  }[cli];
}

// The flags that hand a worker the fake's settings by name, out of the caller's own
// environment. A worker inherits none of them otherwise (umbel#93).
export const namedInEnv = (env: Record<string, string>): string[] =>
  Object.keys(env)
    .filter((name) => name.startsWith('FAKE_'))
    .flatMap((name) => ['--env', name]);

// How to spawn a fake through the operation. `env` adds to what the fake is told.
export function fakeOpts(at: Bench, opts: Partial<SpawnOpts> = {}): SpawnOpts {
  const cli = (opts.provider ?? 'claude') as FakeCli;
  return {
    cwd: at.cwd,
    bin: FAKE[cli],
    ...opts,
    env: { ...at.env, ...fakeEnv(cli, at), ...opts.env },
  };
}

export async function spawnFake(at: Bench, opts: Partial<SpawnOpts> = {}): Promise<Session> {
  return (await spawn(fakeOpts(at, opts))).session;
}

// The fake as a program that knows its settings by itself, for a worker started by
// something that passes it none.
export async function fakeProgram(at: Bench, cli: FakeCli): Promise<string> {
  const bin = join(at.root, 'bin');
  const program = join(bin, cli);
  const settings = Object.entries(fakeEnv(cli, at)).map(
    ([key, value]) => `export ${key}="\${${key}-${value}}"\n`,
  );
  await mkdir(bin, { recursive: true });
  await writeFile(program, `#!/bin/sh\n${settings.join('')}exec '${FAKE[cli]}' "$@"\n`, {
    mode: 0o755,
  });
  return program;
}

// A PATH on which the name of a CLI runs its fake.
export async function pathWith(at: Bench, cli: FakeCli): Promise<string> {
  return `${dirname(await fakeProgram(at, cli))}:${process.env.PATH}`;
}
export interface FakeWorker {
  name: string;
  // What the caller of umbel has in its environment.
  env: Record<string, string>;
}

export interface FakeSpawn {
  provider?: FakeCli;
  name?: string;
  cwd?: string;
  // Settings of the fake, on top of those every one gets.
  fake?: Record<string, string>;
  // More of the caller's environment, and more flags for `umbel spawn`.
  env?: Record<string, string>;
  flags?: string[];
}

// `umbel spawn` on a fake, whatever comes of it.
export async function trySpawnWorker(
  at: Bench,
  { provider = 'claude', name = 'worker', cwd = at.cwd, fake, env, flags = [] }: FakeSpawn = {},
): Promise<{ worker: FakeWorker; spawned: Run }> {
  const told = { ...fakeEnv(provider, at), ...fake };
  const caller = {
    ...at.env,
    UMBEL_CLAUDE_BIN: FAKE[provider],
    // umbel itself runs `opencode export`, by its name.
    ...(provider === 'opencode' ? { ...told, PATH: await pathWith(at, 'opencode') } : {}),
    ...env,
  };
  const settings = Object.entries(told);
  const spawned = await umbel(
    [
      ...['spawn', name, '--provider', provider, '--cwd', cwd, ...flags],
      ...settings.flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    ],
    caller,
  );
  return { worker: { name, env: caller }, spawned };
}

// The same, for a test that needs the worker to be there.
export async function spawnWorker(at: Bench, how: FakeSpawn = {}): Promise<FakeWorker> {
  const { worker, spawned } = await trySpawnWorker(at, how);
  expect(spawned).toMatchObject({ code: 0, stderr: '' });
  return worker;
}

// The whole lines of a log a fake keeps. One it has not begun has none.
export async function linesOf(path: string): Promise<string[]> {
  const text = await readFile(path, 'utf8').catch(() => '');
  return text.split('\n').slice(0, -1);
}
