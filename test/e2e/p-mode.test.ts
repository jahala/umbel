import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSessionNames, readDead } from '../../src/adapters/state/index.ts';
import { killSession } from '../../src/adapters/tmux.ts';
import { runP } from '../../src/operations/run/p-mode.ts';

// ---------------------------------------------------------------------------
// Test isolation
// ---------------------------------------------------------------------------

const RUN_ID = randomBytes(4).toString('hex');
let tmpDir = '';
let projectsDir = '';

async function setup(): Promise<Record<string, string | undefined>> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-p-mode-test-'));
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
// Shared opts builder
// ---------------------------------------------------------------------------

function makeOpts(
  env: Record<string, string | undefined>,
  cwd: string,
  extra: Partial<Parameters<typeof runP>[0]> = {},
): Parameters<typeof runP>[0] {
  const encodedCwd = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const jsonlDir = join(projectsDir, encodedCwd);
  return {
    prompt: 'hello',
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
// Tests
// ---------------------------------------------------------------------------

describe('p-mode', () => {
  // The option is a promise about the worker that answers, and one started
  // without it was never held to it (umbel#92).
  // It answered from the session there was, in another folder or by another CLI,
  // and exited 0.
  test('continues a session only as it was started', async () => {
    const env = await setup();
    const cwd = import.meta.dir;
    const name = sessionName('asis');
    CREATED.push(name);
    await runP(makeOpts(env, cwd, { name, model: 'sonnet' }));
    for (const [asked, flag] of [
      [{ cwd: tmpDir }, '--cwd'],
      [{ provider: 'codex' }, '--provider'],
      [{ model: 'opus' }, '--model'],
      [{ unattended: true }, '--unattended'],
      [{ allowedTools: 'Read' }, '--allowed-tools'],
      [{ permissionMode: 'plan' }, '--permission-mode'],
    ] as const) {
      await expect(runP(makeOpts(env, cwd, { name, ...asked }))).rejects.toThrow(flag);
    }
    // The same call again goes through, and so does one that asks for nothing.
    const again = await runP(makeOpts(env, cwd, { name, model: 'sonnet', prompt: 'again' }));
    expect(again.text).toContain('Response to: again');
    const bare = await runP({ prompt: 'bare', resume: name, env });
    expect(bare.text).toContain('Response to: bare');
  }, 30_000);

  test('--read-only starts a read-only worker, and refuses to continue one that is not', async () => {
    const env = await setup();
    const cwd = import.meta.dir;
    const writer = sessionName('writer');
    const reader = sessionName('reader');
    CREATED.push(writer, reader);
    await runP(makeOpts(env, cwd, { name: writer }));
    await expect(runP(makeOpts(env, cwd, { name: writer, readOnly: true }))).rejects.toThrow(
      /started without --read-only/,
    );
    for (const prompt of ['first', 'second']) {
      const { text } = await runP(makeOpts(env, cwd, { name: reader, readOnly: true, prompt }));
      expect(text).toContain(`Response to: ${prompt}`);
    }
  });

  test('--clean refuses to continue a session that was started without it', async () => {
    const env = await setup();
    const cwd = import.meta.dir;
    const usual = sessionName('usual');
    const clean = sessionName('clean');
    CREATED.push(usual, clean);
    await runP(makeOpts(env, cwd, { name: usual }));
    await expect(runP(makeOpts(env, cwd, { name: usual, clean: true }))).rejects.toThrow(
      /started without --clean/,
    );
    for (const prompt of ['first', 'second']) {
      const { text } = await runP(makeOpts(env, cwd, { name: clean, clean: true, prompt }));
      expect(text).toContain(`Response to: ${prompt}`);
    }
  });

  test('one-shot anonymous: returns response and kills session', async () => {
    const env = await setup();
    const opts = makeOpts(env, tmpDir, { prompt: 'hi' });

    const result = await runP(opts);

    expect(result.text).toContain('Response to: hi');
    expect(result.sessionName).toBeTruthy();
    // Anonymous session should be dead after runP returns
    // (we check tmux — it should be gone)
    const { hasSession } = await import('../support/tmux.ts');
    const alive = await hasSession(result.sessionName);
    expect(alive).toBe(false);
  });

  test('--name foo persists session after runP', async () => {
    const env = await setup();
    const name = sessionName('np');
    CREATED.push(name);

    const opts = makeOpts(env, tmpDir, { prompt: 'hello', name });
    const result = await runP(opts);

    expect(result.text).toContain('Response to: hello');
    expect(result.sessionName).toBe(name);

    const { hasSession } = await import('../support/tmux.ts');
    const alive = await hasSession(name);
    expect(alive).toBe(true);
  });

  // Lines 65-66: named session reuse path — second call with same name reuses existing
  test('--name foo second call reuses existing session (no second spawn)', async () => {
    const env = await setup();
    const name = sessionName('reuse');
    CREATED.push(name);

    // First call: creates the named session
    const opts1 = makeOpts(env, tmpDir, { prompt: 'first', name });
    const result1 = await runP(opts1);
    expect(result1.sessionName).toBe(name);

    // Second call: session already exists — should reuse, not spawn again
    const opts2 = makeOpts(env, tmpDir, { prompt: 'second', name });
    const result2 = await runP(opts2);
    expect(result2.sessionName).toBe(name);
    expect(result2.text).toContain('Response to: second');

    // Verify only one tmux session exists with this name
    const { listSessions } = await import('../support/tmux.ts');
    const sessions = await listSessions();
    const matching = sessions.filter((s) => s === name);
    expect(matching.length).toBe(1);
  });

  test('--resume reuses existing session', async () => {
    const env = await setup();
    const name = sessionName('rs');
    CREATED.push(name);

    // First call creates named session
    const opts1 = makeOpts(env, tmpDir, { prompt: 'first', name });
    await runP(opts1);

    // Second call resumes it
    const opts2 = makeOpts(env, tmpDir, { prompt: 'second', resume: name });
    const result2 = await runP(opts2);

    expect(result2.text).toContain('Response to: second');
    expect(result2.sessionName).toBe(name);
  });

  test('multi-line prompt works', async () => {
    const env = await setup();
    const opts = makeOpts(env, tmpDir, { prompt: 'line1\nline2\nline3' });

    const result = await runP(opts);
    // fake-claude reads multi-line input line-by-line, producing N turns for
    // N lines. wait returns on the first Stop hook fire. Verify the transcript
    // file contains turn 1's response — that's deterministic. (parseTranscript
    // reading "Thinking..." from a started-but-incomplete turn 2 in result.text
    // is a fake-claude artifact, not a production issue: real claude treats
    // bracketed-paste multi-line as a single turn.)
    expect(result.text).toContain('Response to: line');
  });

  test('timeout throws TurnFailedError', async () => {
    const env = await setup();
    const opts = makeOpts(env, tmpDir, {
      prompt: 'slow',
      timeoutMs: 50, // Very short — fake-claude with no delay won't cause timeout normally
      // Force slow response
      env: {
        ...env,
        FAKE_CLAUDE_JSONL_DIR: join(projectsDir, tmpDir.replace(/[^a-zA-Z0-9]/g, '-')),
        FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
        FAKE_CLAUDE_DELAY: '500', // 500ms delay, timeout is 50ms
      },
    });

    await expect(runP(opts)).rejects.toMatchObject({ name: 'TurnFailedError', reason: 'timeout' });
  });

  test('worker that dies mid-turn throws TurnFailedError', async () => {
    const env = await setup();
    // It dies half a second into its turn, with no stop hook. runP must say so,
    // and not hang until the (generous) timeout.
    const opts = makeOpts(env, tmpDir, {
      prompt: 'will crash',
      workerEnv: { FAKE_CLAUDE_DIE_MS: '500' },
      timeoutMs: 30_000,
    });

    await expect(runP(opts)).rejects.toMatchObject({ name: 'TurnFailedError', reason: 'dead' });
  }, 15_000);

  // Nobody was given the session's name, so its record is all that says why.
  test('a failure keeps the record of its worker, and an answer does not', async () => {
    const env = await setup();
    await runP(makeOpts(env, tmpDir));
    expect(await listSessionNames(env)).toEqual([]);

    const dying = { FAKE_CLAUDE_DIE_MS: '200', FAKE_CLAUDE_EXIT_CODE: '7' };
    await expect(runP(makeOpts(env, tmpDir, { workerEnv: dying }))).rejects.toThrow();

    const [name] = await listSessionNames(env);
    expect(name).toStartWith('anon-');
    expect(await readDead(name ?? '', env)).toMatchObject({
      exitCode: 7,
      paneSnapshot: expect.stringContaining('dying now'),
    });
  }, 30_000);

  test('AbortSignal cancels wait and throws TurnFailedError', async () => {
    const env = await setup();
    const ac = new AbortController();
    const opts = makeOpts(env, tmpDir, {
      prompt: 'slow',
      signal: ac.signal,
      env: {
        ...env,
        FAKE_CLAUDE_JSONL_DIR: join(projectsDir, tmpDir.replace(/[^a-zA-Z0-9]/g, '-')),
        FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
        FAKE_CLAUDE_DELAY: '2000', // 2s delay
      },
    });

    // Abort after a short delay
    setTimeout(() => ac.abort(), 100);

    await expect(runP(opts)).rejects.toMatchObject({
      name: 'TurnFailedError',
      reason: 'aborted',
    });
  });
});
