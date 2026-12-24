import { run } from './exec.ts';

// Bounded like every tmux call: a wait that has settled on stop must not be held
// by a listing that never comes (umbel#98).
export const PS_CALL_TIMEOUT_MS = 5_000;

// The machine's processes, for the pane's process tree (core/procs.ts decides
// which of them are commands the worker left running).
export async function list(): Promise<string> {
  return await run(['ps', '-A', '-o', 'pid=,ppid=,args='], { timeoutMs: PS_CALL_TIMEOUT_MS });
}

// Whether a process with this id exists, whoever owns it.
export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
