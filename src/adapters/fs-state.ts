import { randomBytes } from 'node:crypto';
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../core/env.ts';
import { SessionNotFoundError } from '../core/errors.ts';
import { mapLimit } from '../core/map-limit.ts';
import { redactScreen } from '../core/redact.ts';
import type { DeadEvent, ExitRecord, Session, WorkflowRun } from '../core/types.ts';
import {
  DeadEventSchema,
  ExitRecordSchema,
  SessionSchema,
  WorkflowRunSchema,
} from '../core/types.ts';
import { isRunning } from './procs.ts';

// ---------------------------------------------------------------------------
// Path helpers — all accept env explicitly, no direct process.env reads
// ---------------------------------------------------------------------------

export function stateDir(env: Env = {}): string {
  return env.UMBEL_STATE ?? join(homedir(), '.umbel');
}

export function sessionDir(name: string, env: Env = {}): string {
  return join(stateDir(env), 'sessions', name);
}

export function eventsDir(name: string, env: Env = {}): string {
  return join(sessionDir(name, env), 'events');
}

// ---------------------------------------------------------------------------
// The event files: what the hooks, umbel and the launch wrapper write there
// ---------------------------------------------------------------------------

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

// A file's mtime in ms, 0 when it does not exist.
export async function fileMtime(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
}

// The path with its symlinks resolved, undefined when nothing is there.
export async function realPath(path: string): Promise<string | undefined> {
  return await realpath(path).catch(() => undefined);
}

// The newest mtime among a path and, for a directory, its entries: an append
// changes the file and not the directory. 0 when absent.
export async function newestMtime(path: string): Promise<number> {
  const own = await fileMtime(path);
  if (own === 0) return 0;
  const entries = await readdir(path).catch(() => []);
  const mtimes = await Promise.all(entries.map((entry) => fileMtime(join(path, entry))));
  return Math.max(own, ...mtimes);
}

// When an event last happened, 0 when it never has.
export async function eventMtime(name: string, event: EventFile, env: Env = {}): Promise<number> {
  return await fileMtime(eventPath(name, event, env));
}

// What an event file holds, '' when it does not exist.
export async function readEvent(name: string, event: EventFile, env: Env = {}): Promise<string> {
  return await readFile(eventPath(name, event, env), 'utf8').catch(() => '');
}

// A file umbel does not own (a transcript), undefined when it does not exist.
export async function readTextFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

// The newest bytes of a transcript. status asks every live worker which model it
// runs and whether a request is in flight, and a codex rollout can run to
// hundreds of megabytes; both answers are written at the end of a turn, so the
// tail is enough. A partial first line parses to nothing and is skipped by the
// providers' line readers (umbel#69).
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

export async function readTextTail(
  path: string,
  maxBytes = TRANSCRIPT_TAIL_BYTES,
): Promise<string | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  return await file.slice(Math.max(0, file.size - maxBytes)).text();
}

const claimPath = (name: string, env: Env): string => join(stateDir(env), 'spawning', name);

// How the start of a session stands: a spawn is still at it, or was interrupted
// before it could finish. Undefined once a spawn has finished or taken it all back.
export type StartState = 'running' | 'interrupted' | undefined;

export async function startState(name: string, env: Env = {}): Promise<StartState> {
  const holder = await readTextFile(claimPath(name, env));
  if (holder === undefined) return undefined;
  // Empty for the moment between its making and its writing.
  return holder === '' || isRunning(Number(holder)) ? 'running' : 'interrupted';
}

// Lets go of a name whose spawn was interrupted.
export async function dropDeadClaim(name: string, env: Env = {}): Promise<void> {
  if ((await startState(name, env)) === 'interrupted') {
    await rm(claimPath(name, env), { force: true });
  }
}

// Takes a name for one spawn and answers how to let go of it, or undefined while
// another spawn holds it. The file is created by one of them only, and holds the
// spawn's pid so that one that was killed does not hold the name for good.
export async function claimName(
  name: string,
  env: Env = {},
): Promise<(() => Promise<void>) | undefined> {
  const path = claimPath(name, env);
  const take = (): Promise<boolean> =>
    writeFile(path, `${process.pid}`, { flag: 'wx' }).then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code === 'EEXIST') return false;
        throw err;
      },
    );
  await mkdir(join(stateDir(env), 'spawning'), { recursive: true });
  let taken = await take();
  if (!taken) {
    if ((await startState(name, env)) === 'running') return undefined;
    await rm(path, { force: true });
    taken = await take();
  }
  return taken ? () => rm(path, { force: true }) : undefined;
}

// Write an event file with a given mtime, so the mark carries the moment it is
// about and not the moment umbel got round to it.
async function markAt(name: string, event: EventFile, atMs: number, env: Env): Promise<void> {
  const path = eventPath(name, event, env);
  await writeFile(path, '');
  await utimes(path, atMs / 1000, atMs / 1000);
}

// ---------------------------------------------------------------------------
// createSession: an empty record for a new worker
// ---------------------------------------------------------------------------

// A name can be used again once its worker is gone, and everything the last one
// left would answer for the new one: its death, its transcript, and the session
// id its hooks were bound to, which would silence every stop of the new worker.
export async function createSession(name: string, env: Env = {}): Promise<void> {
  await rmSession(name, env);
  await mkdir(eventsDir(name, env), { recursive: true });
}

// The transcript of a worker whose output umbel itself records (agy).
export async function recordTranscriptPath(
  name: string,
  path: string,
  env: Env = {},
): Promise<void> {
  await writeFile(eventPath(name, 'transcript-path', env), `${path}\n`);
}

// ---------------------------------------------------------------------------
// writeJson: whole or not at all
// ---------------------------------------------------------------------------

// A reader of a state file is a separate umbel invocation with no lock to take,
// so the file is written beside its target and renamed over it. The random part
// keeps two writers in one millisecond out of each other's file.
export async function writeJson(dir: string, file: string, value: unknown): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${file}.tmp.${randomBytes(4).toString('hex')}`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(tmp, join(dir, file));
}

// ---------------------------------------------------------------------------
// writeMeta
// ---------------------------------------------------------------------------

export async function writeMeta(name: string, session: Session, env: Env = {}): Promise<void> {
  await writeJson(sessionDir(name, env), 'meta.json', SessionSchema.parse(session));
}

// ---------------------------------------------------------------------------
// readMeta
// ---------------------------------------------------------------------------

export async function readMeta(name: string, env: Env = {}): Promise<Session> {
  const path = join(sessionDir(name, env), 'meta.json');
  const file = Bun.file(path);
  const exists = await file.exists();
  if (!exists) {
    throw new SessionNotFoundError(name);
  }
  const raw = await file.text();
  const parsed = SessionSchema.parse(JSON.parse(raw));
  return parsed;
}

// ---------------------------------------------------------------------------
// writeDead / readDead — events/dead, how the worker went
// ---------------------------------------------------------------------------

// The record outlives the pane it was read from, so a post-mortem needs only
// the session directory. Written once per death; the events dir is created if
// the writer got there before it existed.

export async function writeDead(name: string, event: DeadEvent, env: Env = {}): Promise<void> {
  const { paneSnapshot, ...rest } = DeadEventSchema.parse(event);
  await writeJson(eventsDir(name, env), 'dead', {
    ...rest,
    paneSnapshot: paneSnapshot === undefined ? undefined : redactScreen(paneSnapshot),
  });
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

// null when the worker has not been found dead, or when the record on disk is
// unreadable — a post-mortem that cannot be read is the same as none.
export async function readDead(name: string, env: Env = {}): Promise<DeadEvent | null> {
  const file = Bun.file(join(eventsDir(name, env), 'dead'));
  if (!(await file.exists())) return null;
  try {
    return DeadEventSchema.parse(JSON.parse(await file.text()));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// readExit: events/exit, written by the launch wrapper
// ---------------------------------------------------------------------------

// null while the worker runs, and when the record is unreadable.
export async function readExit(name: string, env: Env = {}): Promise<ExitRecord | null> {
  const file = Bun.file(join(eventsDir(name, env), 'exit'));
  if (!(await file.exists())) return null;
  try {
    return ExitRecordSchema.parse(JSON.parse(await file.text()));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// rmSession — idempotent
// ---------------------------------------------------------------------------

export async function rmSession(name: string, env: Env = {}): Promise<void> {
  await rm(sessionDir(name, env), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// listSessionNames — sorted alphabetically
// ---------------------------------------------------------------------------

const READ_AT_ONCE = 64;

export async function listSessionNames(env: Env = {}): Promise<string[]> {
  const sessionsRoot = join(stateDir(env), 'sessions');
  let entries: string[];
  try {
    entries = await readdir(sessionsRoot);
  } catch {
    return [];
  }

  const recorded = await mapLimit(entries, READ_AT_ONCE, (entry) =>
    Bun.file(join(sessionsRoot, entry, 'meta.json')).exists(),
  );
  return entries.filter((_, i) => recorded[i]).sort();
}

// ---------------------------------------------------------------------------
// Workflow runs
// ---------------------------------------------------------------------------

export function runDir(runId: string, env: Env = {}): string {
  return join(stateDir(env), 'workflows', runId);
}

export async function writeRun(run: WorkflowRun, env: Env = {}): Promise<void> {
  await writeJson(runDir(run.runId, env), 'status.json', run);
}

// Every run with a status, and when that was last written. A directory without
// one is a run being set up this moment.
export async function listRuns(env: Env = {}): Promise<Array<WorkflowRun & { writtenAt: number }>> {
  const ids = await readdir(join(stateDir(env), 'workflows')).catch(() => []);
  const runs = await mapLimit(ids.sort(), READ_AT_ONCE, async (id) => {
    const path = join(runDir(id, env), 'status.json');
    const text = await readTextFile(path);
    if (text === undefined) return [];
    return [{ ...WorkflowRunSchema.parse(JSON.parse(text)), writtenAt: await fileMtime(path) }];
  });
  return runs.flat();
}

export async function rmRun(runId: string, env: Env = {}): Promise<void> {
  await rm(runDir(runId, env), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// filesUnder: every file below a directory, sorted by path
// ---------------------------------------------------------------------------

export interface StoredFile {
  path: string;
  bytes: number;
  writtenAt: number;
}

export const fileExists = async (path: string): Promise<boolean> => await Bun.file(path).exists();

export async function filesUnder(dir: string): Promise<StoredFile[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  const paths = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  return await mapLimit(paths.sort(), READ_AT_ONCE, async (path) => {
    const { size, mtimeMs } = await stat(path);
    return { path, bytes: size, writtenAt: mtimeMs };
  });
}
