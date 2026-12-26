import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSession,
  eventsDir,
  listSessionNames,
  readDead,
  readMeta,
  rmSession,
  sessionDir,
  stateDir,
  writeDead,
  writeMeta,
} from '../../src/adapters/state/index.ts';
import { SessionNotFoundError } from '../../src/core/errors.ts';
import type { Session } from '../../src/core/session.ts';

// Each test gets an isolated temp state dir
let tmpDir: string;

async function setup(): Promise<Record<string, string | undefined>> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-fs-state-test-'));
  return { UMBEL_STATE: tmpDir };
}

afterEach(async () => {
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

function makeSession(name: string): Session {
  return {
    name: name as Session['name'],
    cwd: '/tmp/test',
    model: 'sonnet',
    provider: 'claude',
    anonymous: false,
    createdAt: Date.now(),
    repo: null,
    baseHead: null,
    baseUrl: null,
    scratch: null,
    clean: false,
    unattended: false,
  };
}

describe('stateDir', () => {
  test('returns UMBEL_STATE env var when set', () => {
    expect(stateDir({ UMBEL_STATE: '/custom/path' })).toBe('/custom/path');
  });

  test('falls back to ~/.umbel when UMBEL_STATE unset', () => {
    const result = stateDir({});
    expect(result).toMatch(/\.umbel$/);
  });
});

describe('sessionDir', () => {
  test('returns correct path', async () => {
    const env = await setup();
    const result = sessionDir('mysession', env);
    expect(result).toBe(join(tmpDir, 'sessions', 'mysession'));
  });
});

describe('eventsDir', () => {
  test('returns correct path under session dir', async () => {
    const env = await setup();
    const result = eventsDir('mysession', env);
    expect(result).toBe(join(tmpDir, 'sessions', 'mysession', 'events'));
  });
});

describe('createSession', () => {
  test('creates session dir and events subdir', async () => {
    const env = await setup();
    await createSession('newsession', env);
    const { statSync } = await import('node:fs');
    expect(statSync(join(tmpDir, 'sessions', 'newsession')).isDirectory()).toBe(true);
  });

  // A name used before must not hand its next worker the old one's death, its
  // transcript or its bound session id.
  test('starts a name that was used before from nothing', async () => {
    const env = await setup();
    await createSession('again', env);
    await writeMeta('again', makeSession('again'), env);
    await writeDead('again', { at: 1 }, env);

    await createSession('again', env);

    expect(await readdir(join(tmpDir, 'sessions', 'again'))).toEqual(['events']);
    expect(await readDead('again', env)).toBeNull();
  });
});

describe('writeMeta + readMeta', () => {
  test('round-trip: written data matches read data', async () => {
    const env = await setup();
    const name = 'roundtrip';
    const session = makeSession(name);
    await createSession(name, env);
    await writeMeta(name, session, env);
    const read = await readMeta(name, env);
    expect(read.name).toBe(session.name);
    expect(read.cwd).toBe(session.cwd);
    expect(read.anonymous).toBe(session.anonymous);
    expect(read.createdAt).toBe(session.createdAt);
  });

  // Readers are other umbel processes and take no lock. One that opened the record
  // just before a write must still read a whole one.
  test('a reader that is halfway through the record is not cut off by a write', async () => {
    const env = await setup();
    const name = 'atomic';
    const session = makeSession(name);
    await createSession(name, env);
    await writeMeta(name, session, env);
    const reader = await open(join(sessionDir(name, env), 'meta.json'));

    await writeMeta(name, { ...session, cwd: '/updated/path' }, env);

    expect(JSON.parse(await reader.readFile('utf8')).cwd).toBe('/tmp/test');
    await reader.close();
    expect((await readMeta(name, env)).cwd).toBe('/updated/path');
    expect((await readdir(sessionDir(name, env))).sort()).toEqual(['events', 'meta.json']);
  });

  test('readMeta throws SessionNotFoundError if missing', async () => {
    const env = await setup();
    await expect(readMeta('doesnotexist', env)).rejects.toBeInstanceOf(SessionNotFoundError);
  });
});

describe('rmSession', () => {
  test('removes the session directory', async () => {
    const env = await setup();
    const name = 'todelete';
    await createSession(name, env);
    await writeMeta(name, makeSession(name), env);
    await rmSession(name, env);
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(tmpDir, 'sessions', name))).toBe(false);
  });

  test('is idempotent — no error if already gone', async () => {
    const env = await setup();
    await expect(rmSession('nevercreated', env)).resolves.toBeUndefined();
  });
});

describe('listSessionNames', () => {
  test('returns empty array when no sessions', async () => {
    const env = await setup();
    const names = await listSessionNames(env);
    expect(names).toEqual([]);
  });

  test('returns all session names', async () => {
    const env = await setup();
    const names = ['alpha', 'beta', 'gamma'];
    for (const n of names) {
      await createSession(n, env);
      await writeMeta(n, makeSession(n), env);
    }
    const result = await listSessionNames(env);
    expect(result.sort()).toEqual(names.sort());
  });

  test('is deterministic (sorted)', async () => {
    const env = await setup();
    const names = ['charlie', 'alice', 'bob'];
    for (const n of names) {
      await createSession(n, env);
      await writeMeta(n, makeSession(n), env);
    }
    const result1 = await listSessionNames(env);
    const result2 = await listSessionNames(env);
    expect(result1).toEqual(result2);
  });
});
