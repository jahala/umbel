import type { NeedsInputReason } from './notification.ts';

// ---------------------------------------------------------------------------
// Where a worker stands in its turn, read from when its events last happened
// ---------------------------------------------------------------------------

// Each is a time in ms, 0 when the event never happened.
export interface TurnMarks {
  // umbel typed a prompt or an answer.
  sent: number;
  // The CLI reported that a submitted prompt began a turn. Not every CLI does.
  turnStart: number;
  // The CLI reported the end of a turn.
  stop: number;
  // The worker asked for something.
  notification: number;
}

// PURE. A stop in the same millisecond as the start wins: the turn has ended.
export function turnOpen(marks: TurnMarks): boolean {
  return Math.max(marks.sent, marks.turnStart) > marks.stop;
}

// PURE. Whether the newest notification still stands. An answer sent after it
// settled it, and so did the end of the turn that raised it.
export function notificationStands(marks: TurnMarks): boolean {
  return marks.notification > Math.max(marks.sent, marks.stop);
}

// PURE. A worker blocked on one of these is mid-turn and takes the next text as
// its answer, so that text starts no turn of its own.
export function wantsAnswer(reason: NeedsInputReason | null): boolean {
  return reason === 'permission' || reason === 'question';
}

// PURE. The notification mtime a wait starts from: anything newer settles it as
// `input`. A prompt raised before the wait began is still unanswered, so with a
// turn open it counts, unless an earlier wait has already told the caller about
// it. With no turn open the notification is history (claude's "waiting for your
// input" a minute after it finished) and only a new one counts.
export function notificationBaseline(marks: TurnMarks, reported: number): number {
  if (!turnOpen(marks) || !notificationStands(marks)) return marks.notification;
  return Math.max(marks.sent, reported);
}
