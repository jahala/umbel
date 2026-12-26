import * as tmux from '../../src/adapters/tmux.ts';
import type { WaitResult } from '../../src/operations/wait/result.ts';
import { type WaitOpts, waitFor } from '../../src/operations/wait/wait.ts';

// Does something once the wait has looked at the worker and found nothing to settle
// on, and returns how the wait ended.
export async function actMidWait(
  opts: WaitOpts,
  act: () => unknown | Promise<unknown>,
): Promise<WaitResult> {
  const looked = Promise.withResolvers<void>();
  const paneState: typeof tmux.paneState = async (...args) => {
    looked.resolve();
    return await tmux.paneState(...args);
  };
  const waiting = waitFor({
    timeoutMs: 30_000,
    ...opts,
    deps: { ...opts.deps, tmux: { ...tmux, paneState } },
  });
  await Promise.race([looked.promise, waiting]);
  await act();
  return await waiting;
}
