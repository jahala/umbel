import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Env } from '../../core/env.ts';
import { SessionNotFoundError } from '../../core/errors.ts';
import { mapLimit } from '../../core/map-limit.ts';
import { type Session, SessionSchema } from '../../core/session.ts';
import { READ_AT_ONCE, writeJson } from './files.ts';
import { eventsDir, sessionDir, stateDir } from './paths.ts';

// sessions/<name>/meta.json: one record per worker, dead ones included.

// A name can be used again once its worker is gone, and everything the last one
// left would answer for the new one: its death, its transcript, and the session
// id its hooks were bound to, which would silence every stop of the new worker.
export async function createSession(name: string, env: Env = {}): Promise<void> {
  await rmSession(name, env);
  await mkdir(eventsDir(name, env), { recursive: true });
}

export async function writeMeta(name: string, session: Session, env: Env = {}): Promise<void> {
  await writeJson(sessionDir(name, env), 'meta.json', SessionSchema.parse(session));
}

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

export async function rmSession(name: string, env: Env = {}): Promise<void> {
  await rm(sessionDir(name, env), { recursive: true, force: true });
}

// Sorted by name.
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
