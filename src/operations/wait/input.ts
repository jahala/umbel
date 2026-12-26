import { classifyNotification } from '../../core/notification.ts';
import type { AgentProvider } from '../../core/providers/types.ts';
import { matchedLine, signInCauseNote } from '../../core/startup-dialogs.ts';
import { notificationBaseline } from '../../core/turn.ts';
import { readTurnMarks } from '../turn-marks.ts';
import { failedTurn } from './failure.ts';
import type { WaitResult } from './result.ts';
import { snapshot, type Worker } from './worker.ts';

// A worker blocked on a person is alive and fires no stop, so it would hold the
// wait to its deadline. Its notification hook writes a line instead. The
// returned look settles `input` on one that is newer than the wait's baseline,
// which reaches back to a prompt raised before the wait began and not yet
// reported to any caller. A turn claude's provider refused comes the same way, and
// settles `provider-error` when trying again may work. That one stands for every
// later wait, until a new prompt.
//
// `told` is for the caller of the wait to have the answer: a wait that was called
// off while it looked at the prompt has told nobody, and the next one must.
export interface InputWatch {
  look(): Promise<WaitResult | undefined>;
  told(result: WaitResult): Promise<void>;
}

export async function inputWatch(worker: Worker): Promise<InputWatch> {
  const { name, provider, d, env } = worker;
  const [marks, reported] = await Promise.all([
    readTurnMarks(name, d, env),
    d.fs.eventMtime(name, 'input-reported', env),
  ]);
  let baseline = notificationBaseline(marks, reported);
  let found: WaitResult | undefined;

  const look = async (): Promise<WaitResult | undefined> => {
    const notifiedAt = await d.fs.eventMtime(name, 'notification', env);
    if (notifiedAt <= baseline) return undefined;
    baseline = notifiedAt;
    const asked = classifyNotification(await d.fs.readEvent(name, 'notification', env));
    if (asked.failed === true) return await failedTurn(worker, asked);
    // Informational: a sign-in that succeeded, an elicitation that completed.
    if (asked.reason === null) return undefined;

    const paneSnapshot = await snapshot(worker);
    found =
      asked.reason === 'sign-in'
        ? signedOut(provider, asked.message ?? '', paneSnapshot)
        : {
            stopped: false,
            reason: 'input',
            inputReason: asked.reason,
            message: asked.message,
            paneSnapshot,
          };
    return found;
  };

  return {
    look,
    async told(result) {
      if (found === undefined || result !== found) return;
      await d.fs.markInputReported(name, baseline, env).catch(() => undefined);
    },
  };
}

// A live worker on its sign-in screen waits for a person until one comes: its
// credentials expired, or it never had any. Waiting out the deadline gave a
// conductor a timeout to retry, and the retry met the same screen (umbel#105).
export function signInResult(worker: Worker, pane: string | undefined): WaitResult | undefined {
  const { provider } = worker;
  if (pane === undefined) return undefined;
  const line = matchedLine(pane, provider.signInMatch);
  if (line === undefined) return undefined;
  return signedOut(provider, line, pane, provider.signInCause?.(pane));
}

function signedOut(
  provider: AgentProvider,
  line: string,
  paneSnapshot: string | undefined,
  cause?: string,
): WaitResult {
  return {
    stopped: false,
    reason: 'input',
    inputReason: 'sign-in',
    message: `${provider.name} is asking a person to sign in: "${line}"${signInCauseNote(cause)}`,
    paneSnapshot,
  };
}
