import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as launchFiles from '../../src/adapters/launch-files.ts';
import { isRunning } from '../../src/adapters/procs.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { killSession, newSession } from '../../src/adapters/tmux.ts';
import { kill, killMany } from '../../src/operations/cleanup/kill.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { status } from '../../src/operations/views/status.ts';
import { CLAUDE_BOX } from '../support/claude-screen.ts';
import { bareSession } from '../support/session.ts';
import { hasSession } from '../support/tmux.ts';

// ---------------------------------------------------------------------------
// Test isolation
// ---------------------------------------------------------------------------

const RUN_ID = randomBytes(4).toString('hex');

let tmpDir = '';
let projectsDir = '';

async function setup(): Promise<Record<string, string | undefined>> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-kill-test-'));
  projectsDir = join(tmpDir, 'projects');
  return { UMBEL_STATE: tmpDir };
}

function sessionName(suffix: string): string {
  return `t${RUN_ID}${suffix}`;
}

const CREATED: string[] = [];

afterEach(async () => {
  // Best-effort cleanup for any leftover sessions
  await Promise.all(CREATED.splice(0).map((n) => killSession(n).catch(() => undefined)));
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
    projectsDir = '';
  }
});

// ---------------------------------------------------------------------------
// Shared spawn helper
// ---------------------------------------------------------------------------

function makeSpawnOpts(
  env: Record<string, string | undefined>,
  cwd: string,
  extra?: Partial<Parameters<typeof spawn>[0]>,
): Parameters<typeof spawn>[0] {
  const encodedCwd = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const jsonlDir = join(projectsDir, encodedCwd);
  return {
    cwd,
    bin: join(import.meta.dir, '../fixtures/fake-claude.sh'),
    env: {
      ...env,
      FAKE_CLAUDE_JSONL_DIR: jsonlDir,
      FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
    },
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// kill — existing session
// ---------------------------------------------------------------------------

describe('kill — existing session', () => {
  test('removes the tmux session and keeps the state dir', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    // Don't push to CREATED — kill under test handles cleanup
    const name = session.name;

    await kill({ name, env });

    expect(await hasSession(name)).toBe(false);

    const sessionDir = join(tmpDir, 'sessions', name);
    const { existsSync } = await import('node:fs');
    expect(existsSync(sessionDir)).toBe(true);
  });

  test('purge removes the state dir too', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    const name = session.name;

    await kill({ name, purge: true, env });

    expect(await hasSession(name)).toBe(false);

    const sessionDir = join(tmpDir, 'sessions', name);
    const { existsSync } = await import('node:fs');
    expect(existsSync(sessionDir)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// kill — idempotent
// ---------------------------------------------------------------------------

describe('kill — idempotent', () => {
  test('does not throw when session does not exist in tmux', async () => {
    const env = await setup();
    const name = sessionName('notmux');

    // Create state dir without tmux session
    const { createSession, writeMeta } = await import('../../src/adapters/state/index.ts');
    const { SessionSchema } = await import('../../src/core/session.ts');
    await createSession(name, env);
    const session = SessionSchema.parse({
      name,
      cwd: '/tmp',
      anonymous: true,
      createdAt: Date.now(),
    });
    await writeMeta(name, session, env);

    // Should not throw — killSession is idempotent
    await expect(kill({ name, env })).resolves.toBeUndefined();
  });

  test('does not throw when neither tmux session nor state exists', async () => {
    const env = await setup();
    // A completely non-existent session name
    await expect(kill({ name: sessionName('ghost'), env })).resolves.toBeUndefined();
  });

  test('kill after manual tmux kill does not throw', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    const name = session.name;

    // Kill tmux externally first
    await killSession(name);
    // Now kill via operation — should still succeed
    await expect(kill({ name, env })).resolves.toBeUndefined();
  });

  test('double kill does not throw', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    const name = session.name;

    await kill({ name, env });
    await expect(kill({ name, env })).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// kill — plain tmux session (no umbel state)
// ---------------------------------------------------------------------------

describe('kill — plain tmux session', () => {
  test('kills tmux session even if no state dir exists', async () => {
    const env = await setup();
    const name = sessionName('rawt');
    CREATED.push(name);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });

    await kill({ name, env });
    expect(await hasSession(name)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// kill — a worker that does not go when its terminal does
// ---------------------------------------------------------------------------

// Whether a process still runs. One that has ended keeps its id, in state Z,
// until its parent collects it, which on a loaded machine takes a while.
async function stillRuns(pid: number): Promise<boolean> {
  const ps = Bun.spawn(['ps', '-o', 'stat=', '-p', String(pid)]);
  const state = (await new Response(ps.stdout).text()).trim();
  return state !== '' && !state.startsWith('Z');
}

describe('kill — a worker that ignores signals', () => {
  // tmux only hangs up. gemini 0.46.0 outlived that, and each kill left one
  // running with nothing on any list to show it.
  test.each([
    ['the hangup', 'HUP'],
    ['the hangup and the request to end', 'HUP TERM'],
  ])(
    'ends one that ignores %s',
    async (_what, signals) => {
      const env = await setup();
      const bin = join(tmpDir, 'stubborn.sh');
      const pidFile = join(tmpDir, 'pid');
      await writeFile(
        bin,
        `#!/usr/bin/env bash\ntrap '' ${signals}\necho $$ > '${pidFile}'\necho '${CLAUDE_BOX}'\nwhile :; do sleep 0.2; done\n`,
      );
      await chmod(bin, 0o755);
      const { session } = await spawn({ cwd: tmpDir, bin, env });
      const pid = Number(await Bun.file(pidFile).text());
      expect(await stillRuns(pid)).toBe(true);

      await kill({ name: session.name, env });
      const survived = await stillRuns(pid);
      if (survived) process.kill(pid, 'SIGKILL');
      expect(survived).toBe(false);
    },
    30_000,
  );
});

// ---------------------------------------------------------------------------
// kill: what the worker started ends with it
// ---------------------------------------------------------------------------

describe('kill and the commands a worker left running', () => {
  // A CLI gives a background command a process group of its own, which a hang-up
  // of the pane does not reach.
  test('a command in a process group of its own ends with the worker', async () => {
    const env = await setup();
    const pidFile = join(tmpDir, 'command.pid');
    const command = `set -m; sleep 600 & echo $! > ${pidFile}; wait`;
    const session = await bareSession(`t${RUN_ID}bg`, env, ['bash', '-c', command]);
    let pid = Number.NaN;
    while (!Number.isInteger(pid)) {
      pid = Number.parseInt(await readFile(pidFile, 'utf8').catch(() => ''), 10);
      await Bun.sleep(20);
    }
    expect(isRunning(pid)).toBe(true);

    await kill({ name: session.name, env });
    expect(isRunning(pid)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// kill: a worker whose spawn is not through
// ---------------------------------------------------------------------------

describe('kill during a spawn', () => {
  test('a spawn that has no worker yet starts none after the kill', async () => {
    const env = await setup();
    const name = `t${RUN_ID}early`;
    const settling = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const spawning = spawn(
      makeSpawnOpts(env, '/tmp', {
        name,
        deps: {
          launchFiles: {
            ...launchFiles,
            write: async () => {
              reached.resolve();
              await settling.promise;
            },
          },
        },
      }),
    );
    const outcome = spawning.then(
      () => 'started',
      (err: Error) => err.message,
    );
    await reached.promise;

    expect(await killMany({ names: [name], env })).toEqual([{ name, outcome: 'killed' }]);
    settling.resolve();
    expect(await outcome).toContain('was ended while it was starting');
    expect(await hasSession(name)).toBe(false);
  });

  // Its worker then runs on, on no list, with nobody to end it.
  test('a worker that a failed spawn could not end keeps its record', async () => {
    const env = await setup();
    const name = `t${RUN_ID}stuck`;
    CREATED.push(name);
    let kills = 0;
    const spawning = spawn(
      makeSpawnOpts(env, '/tmp', {
        name,
        deps: {
          tmux: {
            ...tmux,
            lastWords: async () => '',
            newSession: async (...args: Parameters<typeof tmux.newSession>) => {
              await tmux.newSession(...args);
              // Until it is up it can still lose its environment to the unwind, and end.
              const by = Date.now() + 30_000;
              while (!(await tmux.capturePane(name, 0, env)).includes('❯') && Date.now() < by) {
                await Bun.sleep(20);
              }
              throw new Error('the server went quiet');
            },
            // The first clears what an earlier worker of the name left.
            killSession: async (...args: Parameters<typeof tmux.killSession>) => {
              kills += 1;
              if (kills > 1) throw new Error('no answer');
              await tmux.killSession(...args);
            },
          },
        },
      }),
    );
    await expect(spawning).rejects.toThrow('the server went quiet');
    expect((await status({ name, env }))[0]?.alive).toBe(true);
  });
});
