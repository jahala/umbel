import { appendFile, readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import type { Env } from '../../core/env.ts';
import { redactScreen } from '../../core/redact.ts';
import {
  type DeadEvent,
  DeadEventSchema,
  type ExitRecord,
  ExitRecordSchema,
} from '../../core/session.ts';
import { fileMtime, replaceJson } from './files.ts';
import { eventsDir } from './paths.ts';

// sessions/<name>/events: what the hooks, the launch wrapper and umbel itself write
// about one worker.

// stop: a turn ended. turn-start: a submitted prompt began one. sent: umbel
// typed a prompt (its mtime is the moment before typing). notification: the
// worker asked for something. input-reported: a wait told its caller about the
// notification of that mtime. log: one line per event. The rest hold a value.
export type EventFile =
  | 'stop'
  | 'turn-start'
  | 'sent'
  | 'notification'
  | 'input-reported'
  | 'log'
  | 'transcript-path'
  | 'session-id'
  | 'worker-session'
  | 'quota';

export function eventPath(name: string, event: EventFile, env: Env = {}): string {
  return join(eventsDir(name, env), event);
}

// When an event last happened, 0 when it never has.
export async function eventMtime(name: string, event: EventFile, env: Env = {}): Promise<number> {
  return await fileMtime(eventPath(name, event, env));
}

// What an event file holds, '' when it does not exist.
export async function readEvent(name: string, event: EventFile, env: Env = {}): Promise<string> {
  return await readFile(eventPath(name, event, env), 'utf8').catch(() => '');
}

// Write an event file with a given mtime, so the mark carries the moment it is
// about and not the moment umbel got round to it.
async function markAt(name: string, event: EventFile, atMs: number, env: Env): Promise<void> {
  const path = eventPath(name, event, env);
  await writeFile(path, '');
  await utimes(path, atMs / 1000, atMs / 1000);
}

// The transcript of a worker whose output umbel itself records (agy).
export async function recordTranscriptPath(
  name: string,
  path: string,
  env: Env = {},
): Promise<void> {
  await writeFile(eventPath(name, 'transcript-path', env), `${path}\n`);
}

// umbel is about to type into the worker. The line goes in before the text, so
// the log stays in the order things happened however fast the turn is. Answers
// that moment for markSent, from the file system: Linux stamps files a few
// milliseconds behind the process clock, and a mark from the other clock could
// be newer than the stop of a short turn.
export async function logSent(name: string, env: Env = {}): Promise<number> {
  const log = eventPath(name, 'log', env);
  await appendFile(log, `${BigInt(Date.now()) * 1_000_000n} sent\n`);
  // Rounded down: a mark must not round past an event of the same instant.
  return Math.floor(await fileMtime(log));
}

// umbel typed a prompt and the worker took it. Every provider gets this mark, so
// a turn reads open from the send until the next stop even where the CLI
// reports no turn start of its own (codex, agy). It carries the moment
// before typing: a turn can stop before send has confirmed it, and a later mark
// would read that worker busy for good.
export async function markSent(name: string, typedAt: number, env: Env = {}): Promise<void> {
  await markAt(name, 'sent', typedAt, env);
}

// A wait told its caller about the notification written at `notifiedAt`.
export async function markInputReported(
  name: string,
  notifiedAt: number,
  env: Env = {},
): Promise<void> {
  // Rounded up: a file system can keep the mtime coarser than it was read.
  await markAt(name, 'input-reported', Math.ceil(notifiedAt), env);
}

// How the worker went. The record outlives the pane it was read from, so a
// post-mortem needs only the session directory. It is written only into a session
// that still has one: a wait that finds the worker dead must not bring back a
// record that was purged.
export async function writeDead(name: string, event: DeadEvent, env: Env = {}): Promise<void> {
  const { paneSnapshot, ...rest } = DeadEventSchema.parse(event);
  await replaceJson(eventsDir(name, env), 'dead', {
    ...rest,
    paneSnapshot: paneSnapshot === undefined ? undefined : redactScreen(paneSnapshot),
  });
}

// null when the worker has not been found dead.
export async function readDead(name: string, env: Env = {}): Promise<DeadEvent | null> {
  return await readRecord(join(eventsDir(name, env), 'dead'), DeadEventSchema);
}

// null while the worker runs.
export async function readExit(name: string, env: Env = {}): Promise<ExitRecord | null> {
  return await readRecord(join(eventsDir(name, env), 'exit'), ExitRecordSchema);
}

// A record that cannot be read tells a post-mortem no more than a missing one.
async function readRecord<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  try {
    return schema.parse(await Bun.file(path).json());
  } catch {
    return null;
  }
}
