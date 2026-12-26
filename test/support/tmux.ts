import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paneState, paneStates } from '../../src/adapters/tmux.ts';
import type { Env } from '../../src/core/env.ts';
import type { Bench } from './bench.ts';

// Whether tmux holds the session at all, with its worker alive or dead.
export async function hasSession(name: string, env: Env = {}): Promise<boolean> {
  return (await paneState(name, env)).exists;
}

export async function listSessions(env: Env = {}): Promise<string[]> {
  return [...(await paneStates(env)).keys()];
}

// A PATH on which `tmux` first runs a script of the test's own. `real "$@"` in it is
// the real one.
export async function pathWithTmux(at: Bench, script: string): Promise<string> {
  const path = process.env.PATH ?? '';
  const bin = join(at.root, 'tmux-bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'tmux'),
    `#!/usr/bin/env bash\nreal() { PATH='${path}' tmux "$@"; }\n${script}\n`,
    { mode: 0o755 },
  );
  return `${bin}:${path}`;
}
