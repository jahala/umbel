import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSession, eventPath, sessionDir, writeMeta } from '../../src/adapters/state/index.ts';
import { newSession } from '../../src/adapters/tmux.ts';
import type { Env } from '../../src/core/env.ts';
import { type Session, SessionSchema } from '../../src/core/session.ts';

// A session umbel knows, running any command: alive, with a record, and with no
// hook that could ever end a turn. For tests that write its events themselves.
export async function bareSession(
  name: string,
  env: Env,
  cmd: string[] = ['bash'],
  meta: Partial<Session> = {},
): Promise<Session> {
  const session = await recordedSession(name, env, meta);
  await newSession({ name, cwd: session.cwd, cmd }, env);
  return session;
}

// The record alone: a worker whose tmux session is gone.
export async function recordedSession(
  name: string,
  env: Env,
  meta: Partial<Session> = {},
): Promise<Session> {
  const session = SessionSchema.parse({
    name,
    cwd: '/tmp',
    anonymous: false,
    createdAt: Date.now(),
    ...meta,
  });
  await createSession(name, env);
  await writeMeta(name, session, env);
  return session;
}

// The worker's transcript, named as its hook names it.
export async function hookedTranscript(name: string, env: Env, content: string): Promise<string> {
  const path = join(sessionDir(name, env), 'fake-transcript.jsonl');
  await writeFile(path, content, 'utf8');
  await writeFile(eventPath(name, 'transcript-path', env), `${path}\n`, 'utf8');
  return path;
}

// Makes the record one that an umbel wrote before it kept this field.
export async function forgetField(name: string, env: Env, field: keyof Session): Promise<void> {
  const path = join(sessionDir(name, env), 'meta.json');
  const { [field]: _, ...older } = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify(older));
}

// The worker's last notification, as its hook leaves it.
export async function notified(name: string, env: Env, payload: object): Promise<void> {
  await writeFile(eventPath(name, 'notification', env), `${JSON.stringify(payload)}\n`);
}
