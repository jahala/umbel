import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run } from '../../src/adapters/exec.ts';
import * as state from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { SessionNotCreatedError, UmbelUsageError } from '../../src/core/errors.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { bench } from '../support/bench.ts';
import { fakeOpts, linesOf, spawnFake } from '../support/fakes.ts';
import { bareSession } from '../support/session.ts';
import { listSessions } from '../support/tmux.ts';
import { until } from '../support/until.ts';

const at = bench();
const name = 'worker';

describe('spawn: the name', () => {
  test('auto-generates one matching anon-XXXXXX', async () => {
    const session = await spawnFake(at);
    expect(session.name).toMatch(/^anon-[a-z0-9]{6}$/);
    expect(session.anonymous).toBe(true);
  });

  test('uses the one given, anonymous=false', async () => {
    const session = await spawnFake(at, { name });
    expect(String(session.name)).toBe(name);
    expect(session.anonymous).toBe(false);
  });

  test('explicit anonymous=true overrides name-based default', async () => {
    expect((await spawnFake(at, { name, anonymous: true })).anonymous).toBe(true);
  });

  test.each(['INVALID_NAME!', '-bad'])('refuses %s', async (bad) => {
    await expect(spawn(fakeOpts(at, { name: bad }))).rejects.toBeInstanceOf(UmbelUsageError);
  });
});

describe('spawn: the worker', () => {
  test('tmux session is created', async () => {
    const session = await spawnFake(at);
    expect(await listSessions()).toContain(session.name);
  });

  test('meta.json is written to state dir', async () => {
    const session = await spawnFake(at);
    expect(existsSync(join(state.sessionDir(session.name, at.env), 'meta.json'))).toBe(true);
  });

  // Every verb reads the worker's directory from here, whatever directory the
  // caller of that verb is in.
  test('meta.json records the working directory in full', async () => {
    const session = await spawnFake(at, { cwd: 'test/fixtures' });
    expect(session.cwd).toBe(resolve('test/fixtures'));
  });

  test('stop file appears after sending a prompt to fake-claude', async () => {
    const session = await spawnFake(at);
    await tmux.sendText(session.name, 'hello');
    await until('the stop hook', () => state.eventMtime(session.name, 'stop', at.env));
  });

  test('the model reaches the CLI as --model', async () => {
    const argv = join(at.root, 'argv');
    await spawnFake(at, { model: 'sonnet', env: { FAKE_CLAUDE_ARGV: argv } });
    expect((await linesOf(argv)).join(' ')).toContain('--model sonnet');
  });
});

describe('spawn: a start that tmux refuses', () => {
  // The buffer holds the worker's environment, keys and all, until its launch wrapper
  // reads it. Here no wrapper ever runs. Another session keeps the server up, since a
  // server that ends takes its buffers along.
  test('leaves no worker, no record and no environment in tmux', async () => {
    await bareSession('bystander', at.env);
    // tmux takes the buffer, and then refuses the name as a duplicate.
    const nameTaken: typeof tmux.newSession = async (opts, env) => {
      await tmux.newSession({ name, cwd: at.cwd, cmd: ['bash'] }, env);
      await tmux.newSession(opts, env);
    };

    await expect(
      spawn(fakeOpts(at, { name, deps: { tmux: { ...tmux, newSession: nameTaken } } })),
    ).rejects.toThrow('duplicate session');

    expect(await listSessions()).toEqual(['bystander']);
    expect(existsSync(state.sessionDir(name, at.env))).toBe(false);
    expect(await run(['tmux', '-L', tmux.socketFor(at.env), 'list-buffers'])).toBe('');
  });
});

describe('spawn: a start that cannot be recorded', () => {
  test('says why, and leaves no worker and no record', async () => {
    const diskFull: typeof state.writeMeta = async () => {
      throw new Error('disk full');
    };

    await expect(
      spawn(fakeOpts(at, { name, deps: { fs: { ...state, writeMeta: diskFull } } })),
    ).rejects.toThrow('disk full');

    expect(await listSessions()).toEqual([]);
    expect(existsSync(state.sessionDir(name, at.env))).toBe(false);
  });
});

describe('spawn: session verification', () => {
  // `tmux new-session -d` exits 0 once the server takes the command. Under nohup the
  // session was gone right after, and spawn reported a worker (umbel#54).
  test('a session that is gone as soon as it was made is a failed start', async () => {
    const goneAtOnce: typeof tmux.newSession = async (opts, env) => {
      await tmux.newSession(opts, env);
      await tmux.killSession(opts.name, env);
    };

    await expect(
      spawn(fakeOpts(at, { name, deps: { tmux: { ...tmux, newSession: goneAtOnce } } })),
    ).rejects.toBeInstanceOf(SessionNotCreatedError);

    expect(await listSessions()).toEqual([]);
    expect(existsSync(state.sessionDir(name, at.env))).toBe(false);
  });

  // The guarantee is point-in-time, so a worker that dies *during* the startup
  // window is deliberately not asserted here: whether tmux has reaped the pane
  // by the time spawn checks depends on server load, and a test that races the
  // reaper reports load, not correctness. Death after spawn returns belongs to
  // the wait layer (reason: 'dead'), which covers it in wait.test.ts.
  test('a live session passes verification and still returns success', async () => {
    const session = await spawnFake(at, { name });
    expect(await listSessions()).toEqual([session.name]);
  });
});
