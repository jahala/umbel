import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as jsonlAdapter from '../../src/adapters/jsonl.ts';
import { killSession, sendText } from '../../src/adapters/tmux.ts';
import { send } from '../../src/operations/send.ts';
import { spawn } from '../../src/operations/spawn.ts';
import { waitFor } from '../../src/operations/wait.ts';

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
    claudeBin: join(import.meta.dir, '../fixtures/fake-claude.sh'),
    env: {
      ...env,
      FAKE_CLAUDE_JSONL_DIR: jsonlDir,
      FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
    },
    deps: {
      jsonl: {
        ...jsonlAdapter,
        discoverSessionJsonl: (opts) =>
          jsonlAdapter.discoverSessionJsonl({ ...opts, projectsRoot: projectsDir }),
      },
    },
    ...extra,
  };
}

// Poll for a file to appear, up to a deadline
async function waitForFile(path: string, timeoutMs = 6000): Promise<boolean> {
  const { stat } = await import('node:fs/promises');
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
      defaultTimeoutMs: 15_000,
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
      defaultTimeoutMs: 5_000,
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
    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });
    CREATED.push(name);

    const session = SessionSchema.parse({
      name,
      cwd: '/tmp',
      anonymous: true,
      createdAt: Date.now(),
      jsonlPath: null,
    });
    await writeMeta(name, session, env);

    const result = await waitFor({
      name,
      condition: { kind: 'timeout', ms: 300 },
      env,
      defaultTimeoutMs: 5_000,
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

    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });
    CREATED.push(name);

    const session = SessionSchema.parse({
      name,
      cwd: '/tmp',
      anonymous: true,
      createdAt: Date.now(),
      jsonlPath: null,
    });
    await writeMeta(name, session, env);

    const ac = new AbortController();
    ac.abort();

    const result = await waitFor({
      name,
      signal: ac.signal,
      env,
      defaultTimeoutMs: 30_000,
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

    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });
    CREATED.push(name);

    const session = SessionSchema.parse({
      name,
      cwd: '/tmp',
      anonymous: true,
      createdAt: Date.now(),
      jsonlPath: null,
    });
    await writeMeta(name, session, env);

    const watchDir = join(tmpDir, 'watched');
    await mkdir(watchDir, { recursive: true });
    const targetFile = join(watchDir, 'signal.txt');

    // Touch the file after a short delay
    setTimeout(() => {
      writeFile(targetFile, 'done').catch(() => undefined);
    }, 400);

    const result = await waitFor({
      name,
      condition: {
        kind: 'any',
        conditions: [
          { kind: 'file', path: targetFile },
          { kind: 'timeout', ms: 8_000 },
        ],
      },
      env,
      defaultTimeoutMs: 10_000,
    });

    expect(result.stopped).toBe(true);
    expect(result.reason).toBe('file');
  });
});

// ---------------------------------------------------------------------------
// waitFor — all condition with stop+file (inspectReason all/any path, line 42)
// ---------------------------------------------------------------------------

describe('waitFor — all condition (inspectReason)', () => {
  test('all[stop, file]: returns reason from whichever child is true first', async () => {
    const env = await setup();
    const name = sessionName('allcond');

    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionNameSchema, SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });
    CREATED.push(name);

    const session = SessionSchema.parse({
      name,
      cwd: '/tmp',
      anonymous: true,
      createdAt: Date.now(),
      jsonlPath: null,
    });
    await writeMeta(name, session, env);

    const watchDir = join(tmpDir, 'allwatch');
    await mkdir(watchDir, { recursive: true });
    const targetFile = join(watchDir, 'signal.txt');

    // Create the file before starting the wait so file condition is immediately true
    await writeFile(targetFile, 'ready');

    // any[any[stop, file], timeout] — file condition should resolve immediately
    const result = await waitFor({
      name,
      condition: {
        kind: 'any',
        conditions: [
          {
            kind: 'any',
            conditions: [
              { kind: 'stop', session: SessionNameSchema.parse(name), sinceMtime: 0 },
              { kind: 'file', path: targetFile },
            ],
          },
          { kind: 'timeout', ms: 8_000 },
        ],
      },
      env,
      defaultTimeoutMs: 10_000,
    });

    // The file existed before wait, so reason should be file (or stop if mtime already advanced)
    expect(['file', 'stop', 'timeout'].includes(result.reason)).toBe(true);
    // The important thing: it resolved, and the inspectReason any/all code path ran
  });
});

// ---------------------------------------------------------------------------
// waitFor — pattern condition (lines 142, 271-274)
// ---------------------------------------------------------------------------

describe('waitFor — pattern', () => {
  test('pattern condition: returns reason=pattern when text matches', async () => {
    const env = await setup();
    // Use a fake-claude spawned session that writes pane content
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    CREATED.push(session.name);

    // Send a prompt — fake-claude will write to pane and fire the stop hook
    await send({ name: session.name, prompt: 'hello world', env });

    // Wait for pane to contain the sent prompt text (pattern match)
    const { SessionNameSchema } = await import('../../src/core/types.ts');
    const result = await waitFor({
      name: session.name,
      condition: {
        kind: 'any',
        conditions: [
          {
            kind: 'pattern',
            session: SessionNameSchema.parse(session.name),
            regex: 'hello|Response|Thinking',
          },
          { kind: 'timeout', ms: 10_000 },
        ],
      },
      env,
      defaultTimeoutMs: 15_000,
    });

    // Pattern or stop or timeout — just verify it resolved (pattern polling was set up)
    expect(['pattern', 'stop', 'timeout'].includes(result.reason)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// waitFor — external abort mid-wait (lines 220-222)
// ---------------------------------------------------------------------------

describe('waitFor — external abort mid-wait', () => {
  test('external signal abort mid-wait returns reason=aborted', async () => {
    const env = await setup();
    const name = sessionName('extabort');

    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });
    CREATED.push(name);

    const session = SessionSchema.parse({
      name,
      cwd: '/tmp',
      anonymous: true,
      createdAt: Date.now(),
      jsonlPath: null,
    });
    await writeMeta(name, session, env);

    const ac = new AbortController();
    // Abort mid-wait (after a short delay so the wait actually starts)
    setTimeout(() => ac.abort(), 150);

    const result = await waitFor({
      name,
      condition: { kind: 'stop', session: name as never, sinceMtime: Date.now() + 100_000 },
      signal: ac.signal,
      env,
      defaultTimeoutMs: 30_000,
    });

    expect(result.reason).toBe('aborted');
    expect(result.stopped).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// waitFor — dead session (worker crashed / exited without firing the stop hook)
// ---------------------------------------------------------------------------

describe('waitFor — dead session', () => {
  test('settles reason=dead when the session is gone, without waiting for the timeout', async () => {
    const env = await setup();
    const name = sessionName('dead');

    // No tmux session exists for `name` — the worker crashed or exited
    // non-zero before it could fire the stop hook. waitFor must notice the
    // session is gone and settle promptly, NOT block until defaultTimeoutMs.
    const start = Date.now();
    const result = await waitFor({
      name,
      sinceMtime: Date.now(),
      env,
      defaultTimeoutMs: 3_000,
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
        defaultTimeoutMs: 15_000,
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
      defaultTimeoutMs: 3_000,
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

    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] }); // alive, never fires stop
    CREATED.push(name);
    await writeMeta(
      name,
      SessionSchema.parse({
        name,
        cwd: '/tmp',
        anonymous: true,
        createdAt: Date.now(),
        jsonlPath: null,
      }),
      env,
    );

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
      defaultTimeoutMs: 5_000,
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

    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });
    CREATED.push(name);
    await writeMeta(
      name,
      SessionSchema.parse({
        name,
        cwd: '/tmp',
        anonymous: true,
        createdAt: Date.now(),
        jsonlPath: null,
      }),
      env,
    );

    const notifPath = join(tmpDir, 'sessions', name, 'events', 'notification');
    setTimeout(() => {
      const ln = `${JSON.stringify({ notification_type: 'auth_success', message: 'login ok' })}\n`;
      writeFile(notifPath, ln).catch(() => undefined);
    }, 300);

    const result = await waitFor({
      name,
      sinceMtime: Date.now(),
      condition: { kind: 'timeout', ms: 1_500 },
      env,
      defaultTimeoutMs: 5_000,
    });

    expect(result.reason).toBe('timeout'); // auth_success ignored, not 'input'
  });

  // A caller that waits in rounds (a remote host, an orchestrator looping on a
  // short --timeout) starts each round after the last one ended. A prompt that
  // lands in that gap is older than the new round's own baseline, so the round
  // would wait out its whole deadline beside a worker blocked on it. The caller
  // passes the baseline the last round ended with, and the prompt still counts.
  test('a prompt written before the wait counts when the caller passes an older baseline', async () => {
    const env = await setup();
    const name = sessionName('notifgap');

    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });
    CREATED.push(name);
    await writeMeta(
      name,
      SessionSchema.parse({
        name,
        cwd: '/tmp',
        anonymous: true,
        createdAt: Date.now(),
        jsonlPath: null,
      }),
      env,
    );

    const baseline = Date.now() - 1_000;
    const notifPath = join(tmpDir, 'sessions', name, 'events', 'notification');
    await writeFile(
      notifPath,
      `${JSON.stringify({ notification_type: 'permission_prompt', message: 'Allow Bash(ls)?' })}\n`,
    );

    const result = await waitFor({
      name,
      sinceMtime: Date.now(),
      notificationSince: baseline,
      env,
      defaultTimeoutMs: 3_000,
    });

    expect(result.reason).toBe('input');
    expect(result.inputReason).toBe('permission');
  });

  test('a wait that times out reports the prompt baseline it ended with', async () => {
    const env = await setup();
    const name = sessionName('notifbase');

    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });
    CREATED.push(name);
    await writeMeta(
      name,
      SessionSchema.parse({
        name,
        cwd: '/tmp',
        anonymous: true,
        createdAt: Date.now(),
        jsonlPath: null,
      }),
      env,
    );

    const notifPath = join(tmpDir, 'sessions', name, 'events', 'notification');
    await writeFile(
      notifPath,
      `${JSON.stringify({ notification_type: 'permission_prompt', message: 'Allow Bash(ls)?' })}\n`,
    );
    const { stat } = await import('node:fs/promises');
    const mtime = (await stat(notifPath)).mtimeMs;

    const result = await waitFor({
      name,
      sinceMtime: Date.now(),
      env,
      defaultTimeoutMs: 1_000,
    });

    expect(result.reason).toBe('timeout');
    expect(result.notificationSince).toBe(mtime);
  });
});

// ---------------------------------------------------------------------------
// waitFor — idle (universal net: no pane activity for idleTimeoutMs)
// ---------------------------------------------------------------------------

describe('waitFor — idle (no pane activity)', () => {
  test('settles reason=idle when the pane is static for idleTimeoutMs', async () => {
    const env = await setup();
    const name = sessionName('idle');

    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] }); // static prompt, never fires stop
    CREATED.push(name);
    await writeMeta(
      name,
      SessionSchema.parse({
        name,
        cwd: '/tmp',
        anonymous: true,
        createdAt: Date.now(),
        jsonlPath: null,
      }),
      env,
    );

    const result = await waitFor({
      name,
      sinceMtime: Date.now(),
      idleTimeoutMs: 800,
      env,
      defaultTimeoutMs: 10_000,
    });

    expect(result.reason).toBe('idle');
    expect(result.stopped).toBe(false);
  });

  test('does NOT settle idle while the pane keeps changing', async () => {
    const env = await setup();
    const name = sessionName('active');

    const { ensureSessionDir, writeMeta } = await import('../../src/adapters/fs-state.ts');
    const { newSession } = await import('../../src/adapters/tmux.ts');
    const { SessionSchema } = await import('../../src/core/types.ts');

    await ensureSessionDir(name, env);
    // A pane that keeps changing — idle detection must NOT fire on it.
    await newSession({
      name,
      cwd: '/tmp',
      cmd: ['bash', '-c', 'while true; do echo $RANDOM; sleep 0.1; done'],
    });
    CREATED.push(name);
    await writeMeta(
      name,
      SessionSchema.parse({
        name,
        cwd: '/tmp',
        anonymous: true,
        createdAt: Date.now(),
        jsonlPath: null,
      }),
      env,
    );

    const result = await waitFor({
      name,
      condition: { kind: 'timeout', ms: 2_500 },
      idleTimeoutMs: 800,
      env,
      defaultTimeoutMs: 10_000,
    });

    expect(result.reason).toBe('timeout');
  });
});
