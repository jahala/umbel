import { isMet, WAIT_FAILURES } from '../core/wait-reasons.ts';
import type { WaitResult } from '../operations/wait/result.ts';

const present = (text: string | undefined): string | undefined =>
  text === undefined || text.trim() === '' ? undefined : text;

// PURE. What `wait --json` and umbel_wait answer. The reason is always there;
// the last screen is too when the wait gave up, since a caller that branches on
// this object has nothing else to read.
export function waitPayload(result: WaitResult): Omit<WaitResult, 'stopped'> {
  const { stopped: _, message, paneSnapshot, ...rest } = result;
  return { ...rest, message: present(message), paneSnapshot: present(paneSnapshot) };
}

// PURE. The same for a person: nothing for a condition that was simply met.
export function waitReport(name: string, result: WaitResult): string {
  const { reason, message, runningCommands: left = [] } = waitPayload(result);
  const lines: string[] = [];
  if (isMet(reason)) {
    if (message !== undefined) lines.push(`umbel: ${message}`);
    if (left.length > 0) {
      const commands = `${left.length} command${left.length === 1 ? '' : 's'}`;
      const names = left.map((c) => c.command).join(', ');
      lines.push(`umbel: session '${name}' stopped with ${commands} still running: ${names}`);
    }
  } else {
    const why = message === undefined ? '' : `: ${message}`;
    lines.push(`umbel: session '${name}' ${WAIT_FAILURES[reason]}${why}`);
    const screen = present(result.paneSnapshot);
    if (screen !== undefined) lines.push('Last screen:', screen.trimEnd());
  }
  return lines.map((line) => `${line}\n`).join('');
}
