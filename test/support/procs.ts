import { execute } from '../../src/adapters/exec.ts';

// A pid no process has: the one of a child that has ended.
export async function endedPid(): Promise<number> {
  const child = Bun.spawn(['true']);
  await child.exited;
  return child.pid;
}

// Whether a process still runs. One that has ended keeps its id, in state Z,
// until its parent collects it, which on a loaded machine takes a while.
export async function stillRuns(pid: number): Promise<boolean> {
  const state = (await execute(['ps', '-o', 'stat=', '-p', String(pid)])).stdout.trim();
  return state !== '' && !state.startsWith('Z');
}
