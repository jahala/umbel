import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConfineFacts } from '../core/confine.ts';
import { execute } from './exec.ts';
import { realPath } from './state/index.ts';

// Which system's tool confines a worker here.
export const platform: string = process.platform;

// The paths with their symlinks resolved, without those that are not there.
export async function realPaths(paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(paths.map((path) => realPath(path)));
  return [...new Set(found.filter((path) => path !== undefined))];
}

// What lies directly in the home directory, each at its resolved path.
export async function homeEntries(home: string): Promise<ConfineFacts['homeEntries']> {
  const names = await readdir(home);
  const entries = await Promise.all(
    names.sort().map(async (name) => ({ name, path: await realPath(join(home, name)) })),
  );
  return entries.flatMap(({ name, path }) => (path === undefined ? [] : [{ name, path }]));
}

// A system that cannot start one command in this long will not hold a worker.
const TRIAL_TIMEOUT_MS = 10_000;

// Runs a command that does nothing under the script. undefined when it ran, else
// what the system said.
export async function trial(script: string): Promise<string | undefined> {
  const { code, stderr } = await execute(['/bin/sh', '-c', script, 'sh', 'true'], {
    timeoutMs: TRIAL_TIMEOUT_MS,
  });
  return code === 0 ? undefined : stderr.trim() || `exit ${code}`;
}

// Puts a read-only worker's script and scratch directory in its session's own.
export async function install(sessionDir: string, script: string): Promise<void> {
  await writeFile(scriptPath(sessionDir), script, 'utf8');
  await chmod(scriptPath(sessionDir), 0o755);
  await mkdir(scratchDir(sessionDir), { recursive: true });
}

export function scriptPath(sessionDir: string): string {
  return join(sessionDir, 'confine.sh');
}

export function scratchDir(sessionDir: string): string {
  return join(sessionDir, 'scratch');
}
