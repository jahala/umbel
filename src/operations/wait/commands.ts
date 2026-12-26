import type { Env } from '../../core/env.ts';
import { type RunningCommand, runningCommands } from '../../core/procs.ts';
import type { Deps } from '../deps.ts';

// The commands the worker's CLI has running in its pane. After a stop they are
// work the turn started and left behind, so the tree is not quiet yet
// (umbel#106). Undefined when the listing cannot be read, rather than an empty
// list that would claim it is.
export async function commandsLeftRunning(
  name: string,
  d: Pick<Deps, 'tmux' | 'procs'>,
  env: Env,
): Promise<RunningCommand[] | undefined> {
  try {
    const pane = await d.tmux.paneState(name, env);
    if (!pane.exists || pane.pid === undefined) return [];
    return runningCommands(await d.procs.list(), pane.pid);
  } catch {
    return undefined;
  }
}
