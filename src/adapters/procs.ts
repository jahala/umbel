import { descendantGroups } from '../core/procs.ts';
import { run } from './exec.ts';

// Bounded like every tmux call: a wait that has settled on stop must not be held
// by a listing that never comes (umbel#98).
export const PS_CALL_TIMEOUT_MS = 5_000;

// The machine's processes, for the pane's process tree (core/procs.ts decides
// which of them are commands the worker left running).
export async function list(): Promise<string> {
  return await run(['ps', '-A', '-o', 'pid=,ppid=,args='], { timeoutMs: PS_CALL_TIMEOUT_MS });
}

// The process groups of the commands below a pane. None when the listing cannot be
// read: that is no reason to leave the worker running.
export async function groupsBelow(panePid: number): Promise<number[]> {
  try {
    const listing = await run(['ps', '-A', '-o', 'pid=,ppid=,pgid='], {
      timeoutMs: PS_CALL_TIMEOUT_MS,
    });
    const own = listing.split('\n').find((line) => Number.parseInt(line, 10) === process.pid);
    return descendantGroups(listing, panePid, Number(own?.trim().split(/\s+/)[2] ?? 0));
  } catch {
    return [];
  }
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

// How long a process group gets to go after each step, before the next.
const HANGUP_GRACE_MS = 1500;
const TERM_GRACE_MS = 3000;
const GONE_POLL_MS = 25;

// False once the group is empty. A signal is refused only for what is not the
// user's own, or already ended, and neither is this worker's to wait for.
function signalGroup(leader: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-leader, signal);
    return true;
  } catch {
    return false;
  }
}

async function groupGone(leader: number, withinMs: number): Promise<boolean> {
  const by = Date.now() + withinMs;
  while (signalGroup(leader, 0)) {
    if (Date.now() >= by) return false;
    await Bun.sleep(GONE_POLL_MS);
  }
  return true;
}

// Sees a process group end: hangs up on it, asks it to go, then makes it.
export async function endGroup(leader: number): Promise<void> {
  // To kill(2), group 0 is umbel's own and group 1 is every process of the user.
  if (leader <= 1) return;
  signalGroup(leader, 'SIGHUP');
  if (await groupGone(leader, HANGUP_GRACE_MS)) return;
  signalGroup(leader, 'SIGTERM');
  if (await groupGone(leader, TERM_GRACE_MS)) return;
  signalGroup(leader, 'SIGKILL');
  await groupGone(leader, TERM_GRACE_MS);
}
