import { inputMessage } from '../core/idle.ts';
import { classifyNotification } from '../core/notification.ts';
import type { AgentProvider } from '../core/providers/types.ts';
import { matchedLine, signInCauseNote } from '../core/startup-dialogs.ts';
import { notificationBaseline } from '../core/turn.ts';
import { readTurnMarks } from './turn-marks.ts';
import type { WaitResult } from './wait-result.ts';
import { snapshot, type Worker } from './worker.ts';

// A worker blocked on a person is alive and fires no stop, so it would hold the
// wait to its deadline. Its notification hook writes a line instead. The
// returned look settles `input` on one that is newer than the wait's baseline,
// which reaches back to a prompt raised before the wait began and not yet
// reported to any caller.
export async function inputWatch(worker: Worker): Promise<() => Promise<WaitResult | undefined>> {
  const { name, provider, d, env } = worker;
  const [marks, reported] = await Promise.all([
    readTurnMarks(name, d, env),
    d.fs.eventMtime(name, 'input-reported', env),
  ]);
  let baseline = notificationBaseline(marks, reported);

  return async () => {
    const notifiedAt = await d.fs.eventMtime(name, 'notification', env);
    if (notifiedAt <= baseline) return undefined;
    baseline = notifiedAt;
    const asked = classifyNotification(await d.fs.readEvent(name, 'notification', env));
    // Informational: a sign-in that succeeded, an elicitation that completed.
    if (asked.reason === null) return undefined;

    const paneSnapshot = await snapshot(worker);
    // A usage limit and a refused turn fire the same notification as a question,
    // and the caller needs the limit's reset time or the error, not "waiting for
    // your input" (umbel#75, umbel#129). Read from the screen alone: an earlier
    // one stays in scrollback and must not label a later question.
    const screen = await d.tmux.capturePane(name, 0, env).catch(() => '');
    await d.fs.markInputReported(name, notifiedAt, env).catch(() => undefined);
    return {
      stopped: false,
      reason: 'input',
      inputReason: asked.reason,
      message: inputMessage(screen, provider, asked.message),
      paneSnapshot,
    };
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

export function signedOut(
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
