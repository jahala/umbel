import type { TurnFailure } from '../core/providers/types.ts';
import { transcriptPath } from './transcript.ts';
import { readTurnMarks } from './turn-marks.ts';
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
// limit, a model it may not use. The worker sits at its prompt, and the wait held
// to its deadline and could not say why. The transcript records the failure, so
// the look reads its end each time the file has grown, and settles on a failure
// newer than the last prompt.
export function failureWatch(worker: Worker): () => Promise<WaitResult | undefined> {
  const { name, provider, d, env } = worker;
  let read = { path: '', mtime: 0 };
  let failure: TurnFailure | undefined;

  return async () => {
    if (provider.turnFailure === undefined) return undefined;
    const path = await transcriptPath(name, d, env);
    if (path === '') return undefined;
    const mtime = await d.fs.fileMtime(path);
    if (path !== read.path || mtime !== read.mtime) {
      const content = await d.fs.readTextTail(path).catch(() => undefined);
      failure = content === undefined ? undefined : provider.turnFailure(content);
      read = { path, mtime };
    }
    if (failure?.at === undefined) return undefined;
    const { sent } = await readTurnMarks(name, d, env);
    return failure.at > sent ? await failedTurn(worker, failure) : undefined;
  };
}
