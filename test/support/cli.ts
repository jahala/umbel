import { expect } from 'bun:test';
import { join } from 'node:path';
import type { Env } from '../../src/core/env.ts';
import { runCli } from '../../src/faces/cli.ts';

export const MAIN = join(import.meta.dir, '../../src/main.ts');

export interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

interface How {
  stdin?: string;
  cwd?: string;
}

export function startUmbel(args: string[], env: Env = {}, { stdin, cwd }: How = {}) {
  return Bun.spawn(['bun', 'run', MAIN, ...args], {
    cwd,
    stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
}

// The command line as a caller runs it: a process for each verb.
export async function umbel(args: string[], env: Env = {}, how: How = {}): Promise<Run> {
  const proc = startUmbel(args, env, how);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

// The same command line inside the test's own process, which starts sooner. It
// reads its environment there, so `env` is set for as long as the call takes.
export async function umbelHere(args: string[], env: Env = {}): Promise<Run> {
  return await withEnv(env, () => captured(() => runCli(args)));
}

// Sets variables of this process for as long as the call takes. One at a time: of two
// that overlap, the last to end puts back what the other had set.
export async function withEnv<T>(env: Env, body: () => Promise<T>): Promise<T> {
  if ('UMBEL_TMUX_SOCKET' in env) throw new Error('the socket of a test run stays pinned');
  const set = (name: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const saved = Object.keys(env).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(env)) set(name, value);
  try {
    return await body();
  } finally {
    for (const [name, value] of saved) set(name, value);
  }
}

// What a call prints, and the code it returns.
export async function captured(call: () => number | Promise<number>): Promise<Run> {
  const printed = { stdout: '', stderr: '' };
  const originals = (['stdout', 'stderr'] as const).map((stream) => {
    const write = process[stream].write;
    process[stream].write = (chunk: unknown) => {
      printed[stream] += String(chunk);
      return true;
    };
    return () => {
      process[stream].write = write;
    };
  });
  try {
    return { code: await call(), ...printed };
  } finally {
    for (const restore of originals) restore();
  }
}

// One turn, a process for each verb. `send` says where the turn began and `wait`
// has to be told, since the two share nothing else.
export async function turn(
  name: string,
  prompt: string,
  env: Env,
  waitFlags: string[] = ['--timeout', '30s'],
): Promise<Run> {
  const since = await sendFrom(name, prompt, env);
  return await umbel(['wait', '--json', name, '--since', String(since), ...waitFlags], env);
}

// Sends a prompt that has to land, and returns the point to wait from.
export async function sendFrom(name: string, prompt: string, env: Env): Promise<number> {
  const sent = await umbel(['send', '--json', name, prompt], env);
  expect(sent).toMatchObject({ code: 0, stderr: '' });
  return (JSON.parse(sent.stdout) as { sinceMtime: number }).sinceMtime;
}
