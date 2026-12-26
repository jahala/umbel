import { randomBytes } from 'node:crypto';
import { link, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Env } from '../../core/env.ts';
import { isRunning } from '../procs.ts';
import { readTextFile, stateDir } from './index.ts';

// ---------------------------------------------------------------------------
// Claims: what only one umbel process may do to a worker at a time
// ---------------------------------------------------------------------------
//
// $UMBEL_STATE/spawning/<name> is held while a spawn starts the worker, and
// $UMBEL_STATE/sending/<name> while a send types into it. The file names the
// process that holds it, so one that was killed does not hold it for good.

export type ClaimKind = 'spawning' | 'sending';

export interface Claim {
  // False once somebody took it away: a kill, or a process that found it stale.
  held(): Promise<boolean>;
  // Leaves a claim that is no longer this one's alone.
  release(): Promise<void>;
}

// Longer than any spawn takes. The id of a process that has gone is given out
// again, so past this a claim says nothing about whoever has the id now.
const STALE_AFTER_MS = 10 * 60_000;
const POLL_MS = 100;

const claimPath = (kind: ClaimKind, name: string, env: Env): string =>
  join(stateDir(env), kind, name);

async function isStale(path: string, holder: string): Promise<boolean> {
  const pid = Number.parseInt(holder, 10);
  if (!Number.isInteger(pid) || !isRunning(pid)) return true;
  const made = await stat(path).catch(() => undefined);
  return made === undefined || Date.now() - made.mtimeMs > STALE_AFTER_MS;
}

// Whether a process is still at it, or was interrupted before it could finish.
// Undefined when nothing holds the claim.
export type ClaimState = 'running' | 'interrupted' | undefined;

export async function claimState(
  kind: ClaimKind,
  name: string,
  env: Env = {},
): Promise<ClaimState> {
  const path = claimPath(kind, name, env);
  const holder = await readTextFile(path);
  if (holder === undefined) return undefined;
  return (await isStale(path, holder)) ? 'interrupted' : 'running';
}

// Undefined while another process holds it.
export async function takeClaim(
  kind: ClaimKind,
  name: string,
  env: Env = {},
): Promise<Claim | undefined> {
  const path = claimPath(kind, name, env);
  const token = `${process.pid} ${randomBytes(8).toString('hex')}`;
  if ((await claimState(kind, name, env)) === 'interrupted') await rm(path, { force: true });
  if (!(await create(path, token))) return undefined;
  const held = async (): Promise<boolean> => (await readTextFile(path)) === token;
  return {
    held,
    release: async () => {
      if (await held()) await rm(path, { force: true });
    },
  };
}

// The same, for a claim that is held for a moment only. Undefined when it was
// not let go of within the limit.
export async function waitForClaim(
  kind: ClaimKind,
  name: string,
  limitMs: number,
  env: Env = {},
): Promise<Claim | undefined> {
  const by = Date.now() + limitMs;
  for (;;) {
    const claim = await takeClaim(kind, name, env);
    if (claim !== undefined || Date.now() >= by) return claim;
    await Bun.sleep(POLL_MS);
  }
}

// Takes a claim from whoever holds it, who finds out through held(). Answers
// whether a process was still at it.
export async function dropClaim(kind: ClaimKind, name: string, env: Env = {}): Promise<boolean> {
  const running = (await claimState(kind, name, env)) === 'running';
  await rm(claimPath(kind, name, env), { force: true });
  return running;
}

// The file appears with its content in it, and for one process only: a link is
// refused where a file already stands.
async function create(path: string, content: string): Promise<boolean> {
  const draft = `${path}.${randomBytes(4).toString('hex')}`;
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(draft, content);
  try {
    await link(draft, path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    await rm(draft, { force: true });
  }
}
