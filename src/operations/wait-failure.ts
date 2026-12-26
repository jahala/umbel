import type { TurnFailure } from '../core/providers/types.ts';
import { transcriptPath } from './transcript.ts';
import { readTurnMarks } from './turn-marks.ts';
import { signedOut } from './wait-input.ts';
import type { WaitResult } from './wait-result.ts';
import { snapshot, type Worker } from './worker.ts';

export async function failedTurn(worker: Worker, failure: TurnFailure): Promise<WaitResult> {
  return {
    stopped: false,
    reason: 'provider-error',
    message: failure.message,
    paneSnapshot: await snapshot(worker),
  };
}

// codex fires no hook when its provider refuses a turn: an account at its usage
// limit, a model it may not use. Nor does claude when it has no sign-in. The worker
// sits at its prompt, and the wait held on and could not say why. The transcript
// records it, so the look reads its end each time the file has grown, and settles
// on a failure newer than the last prompt.
export function failureWatch(worker: Worker): () => Promise<WaitResult | undefined> {
  const { name, provider, d, env } = worker;
  let read = { path: '', mtime: 0 };
  let failure: TurnFailure | undefined;
  let refusal: TurnFailure | undefined;

  return async () => {
    if (provider.turnFailure === undefined && provider.signInRefusal === undefined) {
      return undefined;
    }
    const path = await transcriptPath(name, d, env);
    if (path === '') return undefined;
    const mtime = await d.fs.fileMtime(path);
    if (path !== read.path || mtime !== read.mtime) {
      const content = await d.fs.readTextTail(path).catch(() => undefined);
      failure = content === undefined ? undefined : provider.turnFailure?.(content);
      refusal = content === undefined ? undefined : provider.signInRefusal?.(content);
      read = { path, mtime };
    }
    const ended = refusal ?? failure;
    if (ended?.at === undefined) return undefined;
    const { sent } = await readTurnMarks(name, d, env);
    if (ended.at <= sent) return undefined;
    return ended === refusal
      ? signedOut(provider, ended.message, await snapshot(worker))
      : await failedTurn(worker, ended);
  };
}
