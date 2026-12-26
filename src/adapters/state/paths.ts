import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Env } from '../../core/env.ts';

// Where everything is under the state root. Each takes the environment it is asked
// about, and none reads process.env.

export function stateDir(env: Env = {}): string {
  return env.UMBEL_STATE ?? join(homedir(), '.umbel');
}

// One spelling for one folder, whether it exists yet or not. The tmux server is
// named after the state root, so a second spelling would look for the workers on
// a server that has none, and take them for dead.
export function canonicalStateDir(given: string | undefined): string {
  let known = resolve(given === undefined || given === '' ? stateDir() : given);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(known), ...missing);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      missing.unshift(basename(known));
      known = dirname(known);
    }
  }
}

export function sessionDir(name: string, env: Env = {}): string {
  return join(stateDir(env), 'sessions', name);
}

export function eventsDir(name: string, env: Env = {}): string {
  return join(sessionDir(name, env), 'events');
}

export function runDir(runId: string, env: Env = {}): string {
  return join(stateDir(env), 'workflows', runId);
}
