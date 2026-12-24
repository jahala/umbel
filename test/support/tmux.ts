import { paneState, paneStates } from '../../src/adapters/tmux.ts';
import type { Env } from '../../src/core/env.ts';

// Whether tmux holds the session at all, with its worker alive or dead.
export async function hasSession(name: string, env: Env = {}): Promise<boolean> {
  return (await paneState(name, env)).exists;
}

export async function listSessions(env: Env = {}): Promise<string[]> {
  return [...(await paneStates(env)).keys()];
}
