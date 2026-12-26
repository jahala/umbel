import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventPath, eventsDir, fileExists, readDead } from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { killSession, sendText } from '../../src/adapters/tmux.ts';
import { kill } from '../../src/operations/cleanup/kill.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { read } from '../../src/operations/views/read.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bareSession, recordedSession } from '../support/session.ts';

// ---------------------------------------------------------------------------
// Test isolation
// ---------------------------------------------------------------------------

const RUN_ID = randomBytes(4).toString('hex');

let tmpDir = '';
let projectsDir = '';

async function setup(): Promise<Record<string, string | undefined>> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-wait-test-'));
  projectsDir = join(tmpDir, 'projects');
  return { UMBEL_STATE: tmpDir };
}

function sessionName(suffix: string): string {
  return `t${RUN_ID}${suffix}`;
}

const CREATED: string[] = [];

afterEach(async () => {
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

// Poll for a file to appear, up to a deadline
async function waitForFile(path: string, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await stat(path);
      return true;
    } catch {
      await Bun.sleep(100);
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// waitFor — stop condition
// ---------------------------------------------------------------------------

describe('waitFor — stop', () => {
  test('returns reason=stop when fake-claude fires the hook', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    CREATED.push(session.name);

    const { sinceMtime } = await send({ name: session.name, prompt: 'hello', env });

    const result = await waitFor({
      name: session.name,
      sinceMtime,
      env,
      timeoutMs: 15_000,
    });

    expect(result.stopped).toBe(true);
    expect(result.reason).toBe('stop');
  });

  test('returns immediately if stop already fired (mtime snapshot older than stop file)', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    CREATED.push(session.name);

    // Send a prompt so fake-claude processes a turn and fires the stop hook
    await sendText(session.name, 'hello');

    // Wait for the stop file to appear
    const stopPath = join(tmpDir, 'sessions', session.name, 'events', 'stop');
    const appeared = await waitForFile(stopPath);
    expect(appeared).toBe(true);

    // sinceMtime=0 means the snapshot was taken before the stop file existed.
    // waitFor should detect it immediately on first check (no waiting needed).
    const result = await waitFor({
      name: session.name,
      sinceMtime: 0,
      env,
      timeoutMs: 5_000,
    });

    expect(result.stopped).toBe(true);
    expect(result.reason).toBe('stop');
  });
});

// ---------------------------------------------------------------------------
// waitFor — timeout
// ---------------------------------------------------------------------------

describe('waitFor — timeout', () => {
  test('returns reason=timeout, stopped=false when timeout fires first', async () => {
    const env = await setup();
    const name = sessionName('timeout');

    // We need a session with meta — use a real bash session (no fake-claude, no stop hook)
    await bareSession(name, env);
    CREATED.push(name);

    const result = await waitFor({
      name,
      condition: { timeout: 300 },
      env,
      timeoutMs: 5_000,
    });

    expect(result.stopped).toBe(false);
    expect(result.reason).toBe('timeout');
  });
});

// ---------------------------------------------------------------------------
// waitFor — abort signal
// ---------------------------------------------------------------------------

describe('waitFor — abort', () => {
  test('returns reason=aborted when signal already aborted before call', async () => {
    const env = await setup();
    const name = sessionName('abort');

    await bareSession(name, env);
    CREATED.push(name);

    const ac = new AbortController();
    ac.abort();

    const result = await waitFor({
      name,
      signal: ac.signal,
      env,
      timeoutMs: 30_000,
    });

    expect(result.stopped).toBe(false);
    expect(result.reason).toBe('aborted');
  });
});

// ---------------------------------------------------------------------------
// waitFor — file condition
// ---------------------------------------------------------------------------

describe('waitFor — file', () => {
  test('returns reason=file when target file is created mid-wait', async () => {
    const env = await setup();
    const name = sessionName('file');

    await bareSession(name, env);
    CREATED.push(name);

    const watchDir = join(tmpDir, 'watched');
    await mkdir(watchDir, { recursive: true });
    const targetFile = join(watchDir, 'signal.txt');

    // Touch the file after a short delay
    setTimeout(() => {
      writeFile(targetFile, 'done').catch(() => undefined);
    }, 400);

    const result = await waitFor({
      name,
      condition: { any: [{ file: targetFile }, { timeout: 8_000 }] },
      env,
      timeoutMs: 10_000,
    });

    expect(result.stopped).toBe(true);
    expect(result.reason).toBe('file');
  });
});

// ---------------------------------------------------------------------------
// waitFor — composed and pattern conditions
// ---------------------------------------------------------------------------

describe('waitFor — composed conditions', () => {
  test('all: a file that is there does not end the wait before the stop', async () => {
    const env = await setup();
    const { session } = await spawn(
      makeSpawnOpts(env, '/tmp', { workerEnv: { FAKE_CLAUDE_DELAY: '1000' } }),
    );
    CREATED.push(session.name);
    const present = join(tmpDir, 'present');
    await writeFile(present, 'ready');
    const { sinceMtime } = await send({ name: session.name, prompt: 'hello', env });

    const result = await waitFor({
      name: session.name,
      condition: { all: ['stop', { file: present }] },
      sinceMtime,
      env,
      timeoutMs: 15_000,
    });

    expect(result.reason).toBe('stop');
    const { mtimeMs } = await stat(join(tmpDir, 'sessions', session.name, 'events', 'stop'));
    expect(mtimeMs).toBeGreaterThan(sinceMtime);
  }, 30_000);

  test('pattern: ends when the pane shows it', async () => {
    const env = await setup();
    const name = sessionName('pattern');
    await bareSession(name, env, ['bash', '-c', 'sleep 0.5; echo READY-NOW; exec sleep 60']);
    CREATED.push(name);

    const result = await waitFor({
      name,
      condition: { pattern: '^READY-\\w+' },
      env,
      timeoutMs: 10_000,
    });

    expect(result).toMatchObject({ stopped: true, reason: 'pattern' });
  }, 15_000);
});

// ---------------------------------------------------------------------------
// waitFor — external abort mid-wait (lines 220-222)
// ---------------------------------------------------------------------------

describe('waitFor — external abort mid-wait', () => {
  test('external signal abort mid-wait returns reason=aborted', async () => {
    const env = await setup();
    const name = sessionName('extabort');

    await bareSession(name, env);
    CREATED.push(name);

    const ac = new AbortController();
    // Abort mid-wait (after a short delay so the wait actually starts)
    setTimeout(() => ac.abort(), 150);

    const result = await waitFor({
      name,
      sinceMtime: Date.now() + 100_000,
      signal: ac.signal,
      env,
      timeoutMs: 30_000,
    });

    expect(result.reason).toBe('aborted');
    expect(result.stopped).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// waitFor — dead session (worker crashed / exited without firing the stop hook)
// ---------------------------------------------------------------------------

describe('waitFor — dead session', () => {
  test('a worker that finished its turn in the instant before it went settles stop', async () => {
    const env = await setup();
    const name = sessionName('lastword');
    CREATED.push(name);
    await bareSession(name, env, ['true']);
    // Its turn ends between the look at its files and the look at its pane.
    const finishingFirst: typeof tmux.paneState = async (...args) => {
      const pane = await tmux.paneState(...args);
      if (pane.dead) await writeFile(eventPath(name, 'stop', env), '');
      return pane;
    };

    const result = await waitFor({
      name,
      sinceMtime: 0,
      env,
      timeoutMs: 20_000,
      deps: { tmux: { ...tmux, paneState: finishingFirst } },
    });

    expect(result).toMatchObject({ stopped: true, reason: 'stop' });
  }, 30_000);

  test('settles reason=dead when the session is gone, without waiting for the timeout', async () => {
    const env = await setup();
    const name = sessionName('dead');

    // No tmux session exists for `name` — the worker crashed or exited
    // non-zero before it could fire the stop hook. waitFor must notice the
    // session is gone and settle promptly, NOT block until timeoutMs.
    await recordedSession(name, env);
    const start = Date.now();
    const result = await waitFor({
      name,
      sinceMtime: Date.now(),
      env,
      timeoutMs: 3_000,
    });
    const elapsed = Date.now() - start;

    expect(result.reason).toBe('dead');
    expect(result.stopped).toBe(false);
    // Proves it returned via liveness detection, not the 3s timeout fallback.
    expect(elapsed).toBeLessThan(1_500);
  });

  test('hands over the last pane from while the worker was alive', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));

    // Kill it mid-wait. The pane is gone the instant the session is, so the
    // only way 'dead' can carry diagnostics is a view captured while it lived —
    // without which a crashed worker leaves nothing at all to read.
    const killAt = setTimeout(() => {
      void killSession(session.name).catch(() => undefined);
    }, 1_200);

    try {
      const result = await waitFor({
        name: session.name,
        sinceMtime: Date.now(),
        env,
        timeoutMs: 15_000,
      });

      expect(result.reason).toBe('dead');
      expect(result.paneSnapshot).toBeDefined();
      expect(result.paneSnapshot).not.toBe('');
    } finally {
      clearTimeout(killAt);
      await killSession(session.name).catch(() => undefined);
    }
  }, 30_000);

  test('a satisfied stop wins over a dead session (real condition checked before liveness)', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    CREATED.push(session.name);

    // fake-claude fires the stop hook for the turn; then we kill the session so
    // it is dead by the time we wait. A completed turn is not a crash — waitFor
    // must still report 'stop', because the real condition is evaluated before
    // the liveness check.
    await send({ name: session.name, prompt: 'hello', env });
    const stopPath = join(tmpDir, 'sessions', session.name, 'events', 'stop');
    expect(await waitForFile(stopPath)).toBe(true);
    await killSession(session.name);

    const result = await waitFor({
      name: session.name,
      sinceMtime: 0,
      env,
      timeoutMs: 3_000,
    });

    expect(result.reason).toBe('stop');
    expect(result.stopped).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// waitFor — input (worker blocked on a permission prompt / idle)
// ---------------------------------------------------------------------------

describe('waitFor — input (notification)', () => {
  test('settles reason=input with the message when events/notification advances', async () => {
    const env = await setup();
    const name = sessionName('input');

    await bareSession(name, env);
    CREATED.push(name);

    // Mid-wait the worker asks for input — the Notification hook appends a JSONL line.
    const notifPath = join(tmpDir, 'sessions', name, 'events', 'notification');
    setTimeout(() => {
      const ln = `${JSON.stringify({ notification_type: 'permission_prompt', message: 'Allow Bash(rm -rf)?' })}\n`;
      writeFile(notifPath, ln).catch(() => undefined);
    }, 300);

    const result = await waitFor({
      name,
      sinceMtime: Date.now(),
      env,
      timeoutMs: 5_000,
    });

    expect(result.reason).toBe('input');
    expect(result.stopped).toBe(false);
    expect(result.inputReason).toBe('permission');
    expect(result.message ?? '').toContain('Allow Bash');
  });

  // An informational notification (auth_success) is NOT the worker awaiting input —
  // waitFor must NOT settle 'input' on it (the classifier returns reason:null).
  test('does not settle input on an informational (auth_success) notification', async () => {
    const env = await setup();
    const name = sessionName('authok');

    await bareSession(name, env);
    CREATED.push(name);

    const notifPath = join(tmpDir, 'sessions', name, 'events', 'notification');
    setTimeout(() => {
      const ln = `${JSON.stringify({ notification_type: 'auth_success', message: 'login ok' })}\n`;
      writeFile(notifPath, ln).catch(() => undefined);
    }, 300);

    const result = await waitFor({
      name,
      sinceMtime: Date.now(),
      condition: { timeout: 1_500 },
      env,
      timeoutMs: 5_000,
    });

    expect(result.reason).toBe('timeout'); // auth_success ignored, not 'input'
  });

  // The worker can ask between the send and the wait, or between two waits of a
  // caller that waits in rounds. It is blocked on it either way.
  test('settles at once on a prompt raised before the wait began', async () => {
    const env = await setup();
    const name = sessionName('notifgap');
    await bareSession(name, env);
    CREATED.push(name);
    await writeFile(join(tmpDir, 'sessions', name, 'events', 'sent'), '');
    await Bun.sleep(20);
    const notifPath = join(tmpDir, 'sessions', name, 'events', 'notification');
    await writeFile(
      notifPath,
      `${JSON.stringify({ notification_type: 'permission_prompt', message: 'Allow Bash(ls)?' })}\n`,
    );

    const first = await waitFor({ name, env, timeoutMs: 3_000 });
    expect(first).toMatchObject({ reason: 'input', inputReason: 'permission' });

    // Reported once: a wait right after it is waiting for what comes next.
    const second = await waitFor({ name, env, timeoutMs: 1_000 });
    expect(second.reason).toBe('timeout');
  });
});

// ---------------------------------------------------------------------------
// waitFor — idle (universal net: no pane activity for idleTimeoutMs)
// ---------------------------------------------------------------------------

describe('waitFor — idle (no pane activity)', () => {
  test('settles reason=idle when the pane is static for idleTimeoutMs', async () => {
    const env = await setup();
    const name = sessionName('idle');

    await bareSession(name, env);
    CREATED.push(name);

    const result = await waitFor({
      name,
      sinceMtime: Date.now(),
      idleTimeoutMs: 800,
      env,
      timeoutMs: 10_000,
    });

    expect(result.reason).toBe('idle');
    expect(result.stopped).toBe(false);
  });

  test('does NOT settle idle while the pane keeps changing', async () => {
    const env = await setup();
    const name = sessionName('active');

    // A pane that keeps changing — idle detection must NOT fire on it.
    await bareSession(name, env, ['bash', '-c', 'while true; do echo $RANDOM; sleep 0.1; done']);
    CREATED.push(name);

    const result = await waitFor({
      name,
      condition: { timeout: 2_500 },
      idleTimeoutMs: 800,
      env,
      timeoutMs: 10_000,
    });

    expect(result.reason).toBe('timeout');
  });
});

// ---------------------------------------------------------------------------
// waitFor — with no baseline
// ---------------------------------------------------------------------------

describe('waitFor — with no sinceMtime', () => {
  // `umbel send; umbel wait; umbel read` answered the second prompt with the
  // first one's reply: the stop of the turn before satisfied the wait.
  test('waits for the turn that is open', async () => {
    const env = await setup();
    const name = sessionName('open');
    const { session } = await spawn(
      makeSpawnOpts({ ...env, FAKE_CLAUDE_DELAY: '6000' }, tmpDir, { name }),
    );
    CREATED.push(session.name);

    for (const prompt of ['first', 'second']) {
      await send({ name, prompt, env });
      expect(await waitFor({ name, timeoutMs: 30_000, env })).toMatchObject({ reason: 'stop' });
      expect((await read({ name, env })).text).toContain(`Response to: ${prompt}`);
      // A minute passes, so the wait does not still look for this turn's answer.
      const past = new Date(Date.now() - 60_000);
      await utimes(join(tmpDir, 'sessions', name, 'events', 'stop'), past, past);
    }
  }, 60_000);

  test('returns at once when no turn is open', async () => {
    const env = await setup();
    const name = sessionName('shut');
    const { session } = await spawn(makeSpawnOpts(env, tmpDir, { name }));
    CREATED.push(session.name);

    await send({ name, prompt: 'only', env });
    await waitFor({ name, timeoutMs: 30_000, env });
    expect(await waitFor({ name, timeoutMs: 5_000, env })).toMatchObject({ reason: 'stop' });
  }, 60_000);
});

// ---------------------------------------------------------------------------
// waitFor: the worker it was asked about, and no other
// ---------------------------------------------------------------------------

describe('waitFor: a name that changes hands', () => {
  test('the next worker of the name does not answer for the last', async () => {
    const env = await setup();
    const name = sessionName('handover');
    await bareSession(name, env);
    CREATED.push(name);
    const waiting = waitFor({ name, sinceMtime: 1, env, timeoutMs: 10_000 });
    await Bun.sleep(300);

    await killSession(name);
    await bareSession(name, env, ['bash'], { createdAt: Date.now() + 1 });
    await writeFile(eventPath(name, 'stop', env), '');

    const result = await waiting;
    expect(result.reason).toBe('dead');
    expect(result.message).toContain('another worker');
    expect(await readDead(name, env)).toBeNull();
  });

  test('a record that was purged during the wait stays gone', async () => {
    const env = await setup();
    const name = sessionName('purged');
    await bareSession(name, env);
    CREATED.push(name);
    const waiting = waitFor({ name, sinceMtime: 1, env, timeoutMs: 10_000 });
    await Bun.sleep(300);

    await kill({ name, purge: true, env });
    expect((await waiting).reason).toBe('dead');
    expect(await fileExists(join(eventsDir(name, env), 'dead'))).toBe(false);
  });
});

describe('waitFor: a prompt nobody was told about', () => {
  test('a wait that was called off leaves it for the next one', async () => {
    const env = await setup();
    const name = sessionName('unheard');
    await bareSession(name, env);
    CREATED.push(name);
    await writeFile(eventPath(name, 'sent', env), '');
    await Bun.sleep(20);
    await writeFile(
      eventPath(name, 'notification', env),
      `${JSON.stringify({ notification_type: 'permission_prompt', message: 'Allow Bash(ls)?' })}\n`,
    );
    const calledOff = new AbortController();
    const first = await waitFor({
      name,
      env,
      timeoutMs: 5_000,
      signal: calledOff.signal,
      deps: {
        tmux: {
          ...tmux,
          // The caller leaves while the wait takes its picture of the prompt.
          capturePane: async (...args: Parameters<typeof tmux.capturePane>) => {
            calledOff.abort();
            return await tmux.capturePane(...args);
          },
        },
      },
    });
    expect(first.reason).toBe('aborted');
    await Bun.sleep(300);

    expect((await waitFor({ name, env, timeoutMs: 2_000 })).reason).toBe('input');
  });
});
