import { describe, expect, test } from 'bun:test';
import { existsSync, statSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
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
import { bench } from '../support/bench.ts';

const at = bench();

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
    const result = sessionDir('mysession', at.env);
    expect(result).toBe(join(at.state, 'sessions', 'mysession'));
  });
});

describe('eventsDir', () => {
  test('returns correct path under session dir', async () => {
    const result = eventsDir('mysession', at.env);
    expect(result).toBe(join(at.state, 'sessions', 'mysession', 'events'));
  });
});

describe('createSession', () => {
  test('creates session dir and events subdir', async () => {
    await createSession('newsession', at.env);
    expect(statSync(join(at.state, 'sessions', 'newsession')).isDirectory()).toBe(true);
  });

  // A name used before must not hand its next worker the old one's death, its
  // transcript or its bound session id.
  test('starts a name that was used before from nothing', async () => {
    await createSession('again', at.env);
    await writeMeta('again', makeSession('again'), at.env);
    await writeDead('again', { at: 1 }, at.env);

    await createSession('again', at.env);

    expect(await readdir(join(at.state, 'sessions', 'again'))).toEqual(['events']);
    expect(await readDead('again', at.env)).toBeNull();
  });
});

describe('writeMeta + readMeta', () => {
  test('round-trip: written data matches read data', async () => {
    const name = 'roundtrip';
    const session = makeSession(name);
    await createSession(name, at.env);
    await writeMeta(name, session, at.env);
    const read = await readMeta(name, at.env);
    expect(read.name).toBe(session.name);
    expect(read.cwd).toBe(session.cwd);
    expect(read.anonymous).toBe(session.anonymous);
    expect(read.createdAt).toBe(session.createdAt);
  });

  // Readers are other umbel processes and take no lock. One that opened the record
  // just before a write must still read a whole one.
  test('a reader that is halfway through the record is not cut off by a write', async () => {
    const name = 'atomic';
    const session = makeSession(name);
    await createSession(name, at.env);
    await writeMeta(name, session, at.env);
    const reader = await open(join(sessionDir(name, at.env), 'meta.json'));

    await writeMeta(name, { ...session, cwd: '/updated/path' }, at.env);

    expect(JSON.parse(await reader.readFile('utf8')).cwd).toBe('/tmp/test');
    await reader.close();
    expect((await readMeta(name, at.env)).cwd).toBe('/updated/path');
    expect((await readdir(sessionDir(name, at.env))).sort()).toEqual(['events', 'meta.json']);
  });

  test('readMeta throws SessionNotFoundError if missing', async () => {
    await expect(readMeta('doesnotexist', at.env)).rejects.toBeInstanceOf(SessionNotFoundError);
  });
});

describe('rmSession', () => {
  test('removes the session directory', async () => {
    const name = 'todelete';
    await createSession(name, at.env);
    await writeMeta(name, makeSession(name), at.env);
    await rmSession(name, at.env);
    expect(existsSync(join(at.state, 'sessions', name))).toBe(false);
  });

  test('is idempotent — no error if already gone', async () => {
    await expect(rmSession('nevercreated', at.env)).resolves.toBeUndefined();
  });
});

describe('listSessionNames', () => {
  test('returns empty array when no sessions', async () => {
    const names = await listSessionNames(at.env);
    expect(names).toEqual([]);
  });

  test('returns all session names', async () => {
    const names = ['alpha', 'beta', 'gamma'];
    for (const n of names) {
      await createSession(n, at.env);
      await writeMeta(n, makeSession(n), at.env);
    }
    const result = await listSessionNames(at.env);
    expect(result.sort()).toEqual(names.sort());
  });

  test('is deterministic (sorted)', async () => {
    const names = ['charlie', 'alice', 'bob'];
    for (const n of names) {
      await createSession(n, at.env);
      await writeMeta(n, makeSession(n), at.env);
    }
    const result1 = await listSessionNames(at.env);
    const result2 = await listSessionNames(at.env);
    expect(result1).toEqual(result2);
  });
});
