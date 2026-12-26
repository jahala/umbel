import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { run } from '../../src/adapters/exec.ts';
import * as state from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { SessionNotCreatedError, UmbelUsageError } from '../../src/core/errors.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { listSessions } from '../support/tmux.ts';

// ---------------------------------------------------------------------------
// Test isolation
// ---------------------------------------------------------------------------

const FAKE_CLAUDE = join(import.meta.dir, '../fixtures/fake-claude.sh');
const RUN_ID = randomBytes(4).toString('hex');

let tmpDir = '';
let projectsDir = '';

async function setup(): Promise<Record<string, string | undefined>> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-spawn-test-'));
  projectsDir = join(tmpDir, 'projects');
  return { UMBEL_STATE: tmpDir };
}

function sessionName(suffix: string): string {
  // Must pass SessionNameSchema: lowercase, starts with letter/digit
  return `t${RUN_ID}${suffix}`;
}

const CREATED: string[] = [];

afterEach(async () => {
  await Promise.all(CREATED.splice(0).map((n) => tmux.killSession(n).catch(() => undefined)));
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
    projectsDir = '';
  }
});

// ---------------------------------------------------------------------------
// Helper: build spawn opts with injected deps pointing at tmp projectsDir
// ---------------------------------------------------------------------------

function makeOpts(
  env: Record<string, string | undefined>,
  cwd: string,
  extra?: Partial<Parameters<typeof spawn>[0]>,
): Parameters<typeof spawn>[0] {
  const encodedCwd = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const jsonlDir = join(projectsDir, encodedCwd);

  const hookPath = join(tmpDir, 'hooks', 'stop.sh');

  return {
    cwd,
    bin: FAKE_CLAUDE,
    env: {
      ...env,
      FAKE_CLAUDE_JSONL_DIR: jsonlDir,
      FAKE_CLAUDE_HOOK: hookPath,
    },
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Anonymous spawn
// ---------------------------------------------------------------------------

describe('spawn — anonymous', () => {
  test('auto-generates name matching anon-XXXXXX pattern', async () => {
    const env = await setup();
    const { session } = await spawn(makeOpts(env, '/tmp'));
    CREATED.push(session.name);
    expect(session.name).toMatch(/^anon-[a-z0-9]{6}$/);
    expect(session.anonymous).toBe(true);
  });

  test('tmux session is created', async () => {
    const env = await setup();
    const { session } = await spawn(makeOpts(env, '/tmp'));
    CREATED.push(session.name);
    const sessions = await listSessions();
    expect(sessions).toContain(session.name);
  });

  test('meta.json is written to state dir', async () => {
    const env = await setup();
    const { session } = await spawn(makeOpts(env, '/tmp'));
    CREATED.push(session.name);
    const metaPath = join(tmpDir, 'sessions', session.name, 'meta.json');
    const s = await stat(metaPath);
    expect(s.isFile()).toBe(true);
  });

  // Every verb reads the worker's directory from here, whatever directory the
  // caller of that verb is in.
  test('meta.json records the working directory in full', async () => {
    const env = await setup();
    const { session } = await spawn(makeOpts(env, 'test/fixtures'));
    CREATED.push(session.name);
    expect(session.cwd).toBe(resolve('test/fixtures'));
  });
});

// ---------------------------------------------------------------------------
// Named spawn
// ---------------------------------------------------------------------------

describe('spawn — named', () => {
  test('uses exact name, anonymous=false', async () => {
    const env = await setup();
    const name = sessionName('named');
    const { session } = await spawn(makeOpts(env, '/tmp', { name }));
    CREATED.push(session.name);
    // Cast to string for comparison — branded type
    expect(session.name as string).toBe(name);
    expect(session.anonymous).toBe(false);
  });

  test('explicit anonymous=true overrides name-based default', async () => {
    const env = await setup();
    const name = sessionName('anon-override');
    const { session } = await spawn(makeOpts(env, '/tmp', { name, anonymous: true }));
    CREATED.push(session.name);
    expect(session.anonymous).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Invalid name
// ---------------------------------------------------------------------------

describe('spawn — invalid name', () => {
  test('throws UmbelUsageError for invalid session name', async () => {
    const env = await setup();
    await expect(spawn(makeOpts(env, '/tmp', { name: 'INVALID_NAME!' }))).rejects.toBeInstanceOf(
      UmbelUsageError,
    );
  });

  test('throws UmbelUsageError for name starting with hyphen', async () => {
    const env = await setup();
    await expect(spawn(makeOpts(env, '/tmp', { name: '-bad' }))).rejects.toBeInstanceOf(
      UmbelUsageError,
    );
  });
});

// ---------------------------------------------------------------------------
// Stop hook fires
// ---------------------------------------------------------------------------

describe('spawn — stop hook', () => {
  test('stop file appears after sending a prompt to fake-claude', async () => {
    const env = await setup();
    const { session } = await spawn(makeOpts(env, '/tmp'));
    CREATED.push(session.name);

    // Send a prompt so fake-claude processes a turn and fires the hook
    const { sendText } = await import('../../src/adapters/tmux.ts');
    await sendText(session.name, 'hello');

    const stopPath = join(tmpDir, 'sessions', session.name, 'events', 'stop');
    const deadline = Date.now() + 6000;
    let found = false;
    while (Date.now() < deadline) {
      try {
        await stat(stopPath);
        found = true;
        break;
      } catch {
        await Bun.sleep(100);
      }
    }
    expect(found).toBe(true);
  });
});

describe('spawn: the model', () => {
  test('reaches the CLI as --model', async () => {
    const env = await setup();
    const argvFile = join(tmpDir, 'argv');
    const bin = join(tmpDir, 'claude');
    await writeFile(
      bin,
      `#!/bin/bash\nprintf '%s\\n' "$@" > '${argvFile}'\nexec '${FAKE_CLAUDE}' "$@"\n`,
      { mode: 0o755 },
    );
    const { session } = await spawn(
      makeOpts(env, '/tmp', { name: sessionName('model'), model: 'sonnet', bin }),
    );
    CREATED.push(session.name);
    expect(await readFile(argvFile, 'utf8')).toContain('--model\nsonnet\n');
  });
});

// ---------------------------------------------------------------------------
// A start that fails leaves nothing behind
// ---------------------------------------------------------------------------

describe('spawn: a start that tmux refuses', () => {
  // The buffer holds the worker's environment, keys and all, until its launch wrapper
  // reads it. Here no wrapper ever runs. Another session keeps the server up, since a
  // server that ends takes its buffers along.
  test('leaves no worker, no record and no environment in tmux', async () => {
    const env = await setup();
    const name = sessionName('refused');
    const bystander = sessionName('bystander');
    CREATED.push(name, bystander);
    await tmux.newSession({ name: bystander, cwd: '/tmp', cmd: ['bash'] }, env);
    // tmux takes the buffer, and then refuses the name as a duplicate.
    const nameTaken: typeof tmux.newSession = async (opts, at) => {
      await tmux.newSession({ name, cwd: '/tmp', cmd: ['bash'] }, at);
      await tmux.newSession(opts, at);
    };

    await expect(
      spawn({
        ...makeOpts(env, '/tmp', { name }),
        deps: { tmux: { ...tmux, newSession: nameTaken } },
      }),
    ).rejects.toThrow('duplicate session');

    expect(await listSessions(env)).toContain(bystander);
    expect(await listSessions(env)).not.toContain(name);
    expect(existsSync(state.sessionDir(name, env))).toBe(false);
    expect(await run(['tmux', '-L', tmux.socketFor(env), 'list-buffers'])).toBe('');
  });
});

describe('spawn: a start that cannot be recorded', () => {
  test('says why, and leaves no worker and no record', async () => {
    const env = await setup();
    const name = sessionName('norecord');
    CREATED.push(name);
    const diskFull: typeof state.writeMeta = async () => {
      throw new Error('disk full');
    };

    await expect(
      spawn({
        ...makeOpts(env, '/tmp', { name }),
        deps: { fs: { ...state, writeMeta: diskFull } },
      }),
    ).rejects.toThrow('disk full');

    expect(await listSessions(env)).not.toContain(name);
    expect(existsSync(state.sessionDir(name, env))).toBe(false);
  });
});

describe('spawn — session verification', () => {
  // `tmux new-session -d` exits 0 once the server takes the command. Under nohup the
  // session was gone right after, and spawn reported a worker (umbel#54).
  test('a session that is gone as soon as it was made is a failed start', async () => {
    const env = await setup();
    const name = sessionName('void');
    CREATED.push(name);
    const goneAtOnce: typeof tmux.newSession = async (opts, at) => {
      await tmux.newSession(opts, at);
      await tmux.killSession(opts.name, at);
    };

    await expect(
      spawn({
        ...makeOpts(env, '/tmp', { name }),
        deps: { tmux: { ...tmux, newSession: goneAtOnce } },
      }),
    ).rejects.toBeInstanceOf(SessionNotCreatedError);

    expect(await listSessions(env)).not.toContain(name);
    expect(existsSync(state.sessionDir(name, env))).toBe(false);
  });

  // The guarantee is point-in-time, so a worker that dies *during* the startup
  // window is deliberately not asserted here: whether tmux has reaped the pane
  // by the time spawn checks depends on server load, and a test that races the
  // reaper reports load, not correctness. Death after spawn returns belongs to
  // the wait layer (reason: 'dead'), which covers it in wait.test.ts.
  test('a live session passes verification and still returns success', async () => {
    const env = await setup();
    const name = sessionName('alive');
    const { session } = await spawn(makeOpts(env, '/tmp', { name }));
    CREATED.push(session.name);
    expect(await listSessions()).toContain(session.name);
  });
});
