/**
 * In-process tests for src/faces/cli.ts
 *
 * Calls runCli([...argv]) directly — no subprocess — so Bun coverage instruments
 * cli.ts. Captures stdout/stderr by monkey-patching process.stdout.write and
 * process.stderr.write; restores in afterEach.
 *
 * The CLI face reads UMBEL_STATE via getCliEnv; beforeAll points it at an
 * isolated tmpdir so these in-proc runs never write to the real ~/.umbel.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventPath } from '../../src/adapters/state/index.ts';
import { killSession } from '../../src/adapters/tmux.ts';
import { runCli } from '../../src/faces/cli.ts';
import { hasSession } from '../support/tmux.ts';

// ---------------------------------------------------------------------------
// Test isolation
// ---------------------------------------------------------------------------

const RUN_ID = randomBytes(4).toString('hex');
// tmpDir holds JSONL/fake-claude dirs AND (via UMBEL_STATE, set in beforeAll)
// all CLI session state — so these in-proc runs never touch the real ~/.umbel.
let tmpDir = '';
let projectsDir = '';
let savedUmbelState: string | undefined;

function sessionName(suffix: string): string {
  return `t${RUN_ID}${suffix}`;
}

const CREATED: string[] = [];

beforeAll(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-cli-inproc-'));
  projectsDir = join(tmpDir, 'projects');
  savedUmbelState = process.env.UMBEL_STATE;
  process.env.UMBEL_STATE = tmpDir;
});

afterEach(async () => {
  await Promise.all(CREATED.splice(0).map((n) => killSession(n).catch(() => undefined)));
});

afterAll(async () => {
  if (savedUmbelState === undefined) delete process.env.UMBEL_STATE;
  else process.env.UMBEL_STATE = savedUmbelState;
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
  }
});

// The CLI launches the fake claude, which writes the arguments it was given to
// the file `body` gets.
async function withFakeClaude(body: (argvFile: string) => Promise<void>): Promise<void> {
  const argvFile = join(tmpDir, 'argv');
  const bin = join(tmpDir, 'claude');
  await writeFile(
    bin,
    `#!/bin/bash\nprintf '%s\\n' "$@" > '${argvFile}'\n` +
      `export FAKE_CLAUDE_JSONL_DIR='${projectsDir}' FAKE_CLAUDE_HOOK='${join(tmpDir, 'hooks', 'stop.sh')}'\n` +
      `exec '${join(import.meta.dir, '../fixtures/fake-claude.sh')}' "$@"\n`,
    { mode: 0o755 },
  );
  const saved = process.env.UMBEL_CLAUDE_BIN;
  process.env.UMBEL_CLAUDE_BIN = bin;
  try {
    await body(argvFile);
  } finally {
    if (saved === undefined) delete process.env.UMBEL_CLAUDE_BIN;
    else process.env.UMBEL_CLAUDE_BIN = saved;
  }
}

// ---------------------------------------------------------------------------
// stdout/stderr capture
// ---------------------------------------------------------------------------

interface CapturedIO {
  stdout: string;
  stderr: string;
}

type WriteType = typeof process.stdout.write;

async function runWithCapture(fn: () => Promise<number>): Promise<{ code: number } & CapturedIO> {
  let stdout = '';
  let stderr = '';

  const origStdout = process.stdout.write.bind(process.stdout) as WriteType;
  const origStderr = process.stderr.write.bind(process.stderr) as WriteType;

  (process.stdout as { write: unknown }).write = (chunk: unknown) => {
    stdout += typeof chunk === 'string' ? chunk : String(chunk);
    return true;
  };
  (process.stderr as { write: unknown }).write = (chunk: unknown) => {
    stderr += typeof chunk === 'string' ? chunk : String(chunk);
    return true;
  };

  let code = 1;
  try {
    code = await fn();
  } finally {
    process.stdout.write = origStdout;
    process.stderr.write = origStderr;
  }

  return { code, stdout, stderr };
}

// ---------------------------------------------------------------------------
// Helper: spawn a session via the CLI itself (state isolated to tmpDir via UMBEL_STATE)
// ---------------------------------------------------------------------------

async function cliSpawnSession(name: string): Promise<{ code: number } & CapturedIO> {
  const savedBin = process.env.UMBEL_CLAUDE_BIN;
  const savedJsonlDir = process.env.FAKE_CLAUDE_JSONL_DIR;
  const savedHook = process.env.FAKE_CLAUDE_HOOK;

  process.env.UMBEL_CLAUDE_BIN = join(import.meta.dir, '../fixtures/fake-claude.sh');
  process.env.FAKE_CLAUDE_JSONL_DIR = projectsDir;
  process.env.FAKE_CLAUDE_HOOK = join(tmpDir, 'hooks', 'stop.sh');

  try {
    CREATED.push(name);
    return await runWithCapture(() => runCli(['spawn', '--name', name, '--cwd', tmpDir]));
  } finally {
    // biome assignment-not-delete: setting to undefined removes the env var
    // for child processes (Bun.spawn ignores undefined values).
    process.env.UMBEL_CLAUDE_BIN = savedBin;
    process.env.FAKE_CLAUDE_JSONL_DIR = savedJsonlDir;
    process.env.FAKE_CLAUDE_HOOK = savedHook;
  }
}

// ---------------------------------------------------------------------------
// --help / --version / bare invocation
// ---------------------------------------------------------------------------

describe('cli — help and version', () => {
  test('--help exits 0 with usage text including verb names', async () => {
    const { code, stdout } = await runWithCapture(() => runCli(['--help']));
    expect(code).toBe(0);
    expect(stdout).toContain('umbel');
    expect(stdout).toContain('spawn');
    expect(stdout).toContain('send');
    expect(stdout).toContain('wait');
  });

  test('-h exits 0', async () => {
    const { code, stdout } = await runWithCapture(() => runCli(['-h']));
    expect(code).toBe(0);
    expect(stdout).toContain('umbel');
  });

  test('spawn --help prints spawn flags, not the global usage, and exits 0', async () => {
    const { code, stdout } = await runWithCapture(() => runCli(['spawn', '--help']));
    expect(code).toBe(0);
    expect(stdout).toContain('umbel spawn');
    expect(stdout).toContain('--provider');
    expect(stdout).toContain('--unattended');
    expect(stdout).not.toContain('Verbs:');
  });

  test('kill -h prints kill flags and its exit codes', async () => {
    const { code, stdout } = await runWithCapture(() => runCli(['kill', '-h']));
    expect(code).toBe(0);
    expect(stdout).toContain('--dry-run');
    expect(stdout).toContain('--prefix');
    expect(stdout).toContain('Exit codes:');
  });

  test('a verb help page runs no verb', async () => {
    // prune would sweep state if it ran; --help must answer before dispatch.
    const { code, stdout } = await runWithCapture(() => runCli(['prune', '--help']));
    expect(code).toBe(0);
    expect(stdout).toContain('--older-than');
    expect(stdout).not.toContain('removed');
  });

  test('an unknown verb with --help falls back to the global usage', async () => {
    const { code, stdout } = await runWithCapture(() => runCli(['bogus', '--help']));
    expect(code).toBe(0);
    expect(stdout).toContain('Verbs:');
  });

  test('--version exits 0 with version string', async () => {
    const { code, stdout } = await runWithCapture(() => runCli(['--version']));
    expect(code).toBe(0);
    expect(stdout).toMatch(/umbel \d/);
  });

  test('bare invocation (no args) exits 2 and shows help', async () => {
    const { code, stdout } = await runWithCapture(() => runCli([]));
    expect(code).toBe(2);
    expect(stdout).toContain('umbel');
  });

  // parseArgv: -- separator treats remaining args as positionals (lines 63-66)
  test('-- separator passes remaining as positionals (triggers unknown-verb path)', async () => {
    // 'spawn' verb + '--' + 'extra' — 'extra' becomes a positional of the spawn cmd
    // Actually -- is handled at the top level of parseArgv:
    // runCli(['--', 'spawn']) → positionals = ['spawn'], verb='spawn', calls verbSpawn
    // without --name or --cwd → uses process.cwd()
    // We just need the -- path to be hit, so verify it doesn't crash on unknown
    const { code } = await runWithCapture(() => runCli(['--', 'bogus-double-dash']));
    // The -- makes 'bogus-double-dash' a positional → unknown verb
    expect(code).toBe(2);
  });

  // parseArgv: --key=value flag syntax (line 71)
  test('--key=value flag syntax is parsed correctly', async () => {
    // spawn --name=INVALID passes INVALID as name value; invalid name → exit 2
    const { code, stderr } = await runWithCapture(() => runCli(['spawn', '--name=INVALID NAME!']));
    expect(code).toBe(2);
    expect(stderr.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Unknown verb
// ---------------------------------------------------------------------------

describe('cli — unknown verb', () => {
  test('unknown verb exits 2 and mentions the bad name', async () => {
    const { code, stderr } = await runWithCapture(() => runCli(['bogus-verb-xyz']));
    expect(code).toBe(2);
    expect(stderr).toContain("unknown verb 'bogus-verb-xyz'");
  });
});

// ---------------------------------------------------------------------------
// spawn
// ---------------------------------------------------------------------------

describe('cli — spawn', () => {
  test('spawn --name INVALID exits 2 with error about name', async () => {
    const { code, stderr } = await runWithCapture(() =>
      runCli(['spawn', '--name', 'INVALID NAME!']),
    );
    expect(code).toBe(2);
    expect(stderr.length).toBeGreaterThan(0);
  });

  test('spawn --name valid exits 0 and prints session name', async () => {
    const name = sessionName('sp');
    expect(await cliSpawnSession(name)).toMatchObject({ code: 0, stdout: `spawned: ${name}\n` });
  });
});

// ---------------------------------------------------------------------------
// send
// ---------------------------------------------------------------------------

describe('cli — send', () => {
  test('send to non-existent session exits 1', async () => {
    const { code, stderr } = await runWithCapture(() =>
      runCli(['send', `bogus-${RUN_ID}`, 'hello']),
    );
    expect(code).toBe(1);
    expect(stderr.length).toBeGreaterThan(0);
  });

  test('send missing name exits 2 (usage error)', async () => {
    const { code, stderr } = await runWithCapture(() => runCli(['send']));
    expect(code).toBe(2);
    expect(stderr).toContain('send:');
  });
});

// ---------------------------------------------------------------------------
// wait — usage error paths (no state needed)
// ---------------------------------------------------------------------------

describe('cli — wait usage errors', () => {
  test('wait --until file missing --file exits 2 with usage error', async () => {
    const { code, stderr } = await runWithCapture(() =>
      runCli(['wait', 'somesession', '--until', 'file']),
    );
    expect(code).toBe(2);
    expect(stderr).toContain('--file');
  });

  test('wait --until pattern missing --pattern exits 2', async () => {
    const { code, stderr } = await runWithCapture(() =>
      runCli(['wait', 'somesession', '--until', 'pattern']),
    );
    expect(code).toBe(2);
    expect(stderr).toContain('--pattern');
  });

  test.each([
    [['--until', 'bogus'], 'bogus'],
    [['--until', 'pattern', '--pattern', '('], 'not a valid regular expression'],
    [['--timeout', 'soon'], 'soon'],
    [['--since', 'yesterday'], '--since'],
    [['--untill', 'stop'], '--untill'],
    [['another'], 'another'],
  ])('wait NAME %j exits 2 and names what it cannot use', async (flags, named) => {
    const { code, stderr } = await runWithCapture(() => runCli(['wait', 'somesession', ...flags]));
    expect(code).toBe(2);
    expect(stderr).toContain(named);
  });

  test('wait missing name exits 2', async () => {
    const { code, stderr } = await runWithCapture(() => runCli(['wait']));
    expect(code).toBe(2);
    expect(stderr).toContain('wait:');
  });
});

// ---------------------------------------------------------------------------
// wait — timeout path (line 381: result.reason === 'timeout' → return 124)
// ---------------------------------------------------------------------------

describe('cli — wait timeout', () => {
  test('wait --until file --timeout 200ms times out and exits 124', async () => {
    const name = sessionName('waitfile');
    await cliSpawnSession(name);

    const nonexistentFile = join(tmpDir, `will-never-exist-${RUN_ID}.txt`);

    // Wait for a file that will never appear; 200ms timeout → WaitTimeoutError → exit 124
    const { code } = await runWithCapture(() =>
      runCli(['wait', name, '--until', 'file', '--file', nonexistentFile, '--timeout', '200ms']),
    );

    expect(code).toBe(124);
  });
});

// ---------------------------------------------------------------------------
// status / ls
// ---------------------------------------------------------------------------

describe('cli — status', () => {
  test('status NAME for existing session shows session row', async () => {
    const name = sessionName('statname');
    await cliSpawnSession(name);

    const { code, stdout } = await runWithCapture(() => runCli(['status', name]));
    expect(code).toBe(0);
    expect(stdout).toContain(name);
  });

  test('status --json prints a parseable JSON array with needsInput', async () => {
    const name = sessionName('statjson');
    await cliSpawnSession(name);

    const { code, stdout } = await runWithCapture(() => runCli(['status', name, '--json']));
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout) as Array<{ name: string; needsInput: boolean }>;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0]?.name).toBe(name);
    expect(typeof parsed[0]?.needsInput).toBe('boolean');
  });

  test('status missing-session exits 1', async () => {
    const { code } = await runWithCapture(() => runCli(['status', `nonexistent-${RUN_ID}`]));
    expect(code).toBe(1);
  });

  test('status with no name lists every live session', async () => {
    const names = [sessionName('all1'), sessionName('all2')];
    for (const name of names) await cliSpawnSession(name);

    const { code, stdout } = await runWithCapture(() => runCli(['status']));
    expect(code).toBe(0);
    for (const name of names) expect(stdout).toContain(name);
  });
});

describe('cli — ls', () => {
  test('ls shows sessions table containing spawned session', async () => {
    const name = sessionName('lsname');
    await cliSpawnSession(name);

    const { code, stdout } = await runWithCapture(() => runCli(['ls']));
    expect(code).toBe(0);
    expect(stdout).toContain(name);
  });
});

// ---------------------------------------------------------------------------
// kill
// ---------------------------------------------------------------------------

describe('cli — kill', () => {
  test('kill session exits 0 and session is gone', async () => {
    const name = sessionName('killtest');
    await cliSpawnSession(name);

    const { code } = await runWithCapture(() => runCli(['kill', name]));
    expect(code).toBe(0);
    expect(await hasSession(name)).toBe(false);

    // Remove from CREATED since already killed
    const idx = CREATED.indexOf(name);
    if (idx !== -1) CREATED.splice(idx, 1);
  });

  test('kill --purge: exits 0 and the state dir is gone', async () => {
    const name = sessionName('purged');
    await cliSpawnSession(name);

    const { code } = await runWithCapture(() => runCli(['kill', name, '--purge']));
    expect(code).toBe(0);

    const { existsSync } = await import('node:fs');
    expect(existsSync(join(tmpDir, 'sessions', name))).toBe(false);
    // Remove from CREATED since already killed
    const idx = CREATED.indexOf(name);
    if (idx !== -1) CREATED.splice(idx, 1);
  });

  test('kill missing name exits 2 (usage error)', async () => {
    const { code, stderr } = await runWithCapture(() => runCli(['kill']));
    expect(code).toBe(2);
    expect(stderr).toContain('kill:');
  });
});

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------

describe('cli — read', () => {
  test('read missing name exits 2 (usage error)', async () => {
    const { code, stderr } = await runWithCapture(() => runCli(['read']));
    expect(code).toBe(2);
    expect(stderr).toContain('read:');
  });

  test('read session with JSONL outputs last assistant message', async () => {
    // We need a session with a JSONL file that has an assistant message.
    // Since CLI spawn doesn't inject FAKE_CLAUDE_HOOK into tmux env, fake-claude
    // won't fire the stop hook. Use the spawn operation directly to set up the
    // session with all required env vars (same pattern as other integration tests).
    const { spawn: spawnOp } = await import('../../src/operations/spawn/spawn.ts');
    const { send } = await import('../../src/operations/send/send.ts');
    const { waitFor } = await import('../../src/operations/wait/wait.ts');

    const name = sessionName('readtest');
    CREATED.push(name);

    const encodedCwd = tmpDir.replace(/[^a-zA-Z0-9]/g, '-');
    const jsonlDir = join(projectsDir, encodedCwd);
    await mkdir(jsonlDir, { recursive: true });

    // Spawn with deps override so jsonl is discovered from our projectsDir.
    // UMBEL_STATE=tmpDir isolates all state; the hook is installed under tmpDir.
    await spawnOp({
      name,
      cwd: tmpDir,
      bin: join(import.meta.dir, '../fixtures/fake-claude.sh'),
      env: {
        UMBEL_STATE: tmpDir,
        FAKE_CLAUDE_JSONL_DIR: jsonlDir,
        FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
      },
    });

    // All operations use UMBEL_STATE=tmpDir, matching the CLI read below — the
    // whole chain (spawn → send → wait → read) stays isolated to tmpDir.
    const sendResult = await send({ name, prompt: 'hello read', env: { UMBEL_STATE: tmpDir } });

    await waitFor({
      name,
      sinceMtime: sendResult.sinceMtime,
      timeoutMs: 15_000,
      env: { UMBEL_STATE: tmpDir },
    });

    // verbRead reads meta from tmpDir (UMBEL_STATE) and uses its stored jsonlPath
    const { code, stdout } = await runWithCapture(() => runCli(['read', name]));
    expect(code).toBe(0);
    expect(stdout).toContain('Response to: hello read');
  }, 30_000);
});

// ---------------------------------------------------------------------------
// capture
// ---------------------------------------------------------------------------

describe('cli — capture', () => {
  test('capture prints the screen of the worker', async () => {
    const name = sessionName('capturetest');
    await cliSpawnSession(name);

    const { code, stdout } = await runWithCapture(() => runCli(['capture', name, '--lines', '10']));
    expect(code).toBe(0);
    // The input box, which spawn waited for.
    expect(stdout).toContain('❯');
  });

  test('capture missing name exits 2 (usage error)', async () => {
    const { code, stderr } = await runWithCapture(() => runCli(['capture']));
    expect(code).toBe(2);
    expect(stderr).toContain('capture:');
  });
});

// ---------------------------------------------------------------------------
// logs
// ---------------------------------------------------------------------------

describe('cli — logs', () => {
  test('logs prints the event log', async () => {
    const name = sessionName('logstest');
    await cliSpawnSession(name);

    const log = '1700000000000 turn-start\n1700000001000 stop\n';
    await writeFile(eventPath(name, 'log', { UMBEL_STATE: tmpDir }), log);

    const { code, stdout } = await runWithCapture(() => runCli(['logs', name]));
    expect(code).toBe(0);
    expect(stdout).toBe(log);
  });

  test('logs missing name exits 2 (usage error)', async () => {
    const { code, stderr } = await runWithCapture(() => runCli(['logs']));
    expect(code).toBe(2);
    expect(stderr).toContain('logs:');
  });
});

// ---------------------------------------------------------------------------
// run (workflow)
// ---------------------------------------------------------------------------

describe('cli — run', () => {
  test('run missing file exits 2 (usage error)', async () => {
    const { code, stderr } = await runWithCapture(() => runCli(['run']));
    expect(code).toBe(2);
    expect(stderr).toContain('run:');
  });

  test('run exits 0 when every step finished, and with the code of the failure when one did not', async () => {
    const file = join(tmpDir, 'one-step.yaml');
    const prompt = (text: string): Promise<void> =>
      writeFile(
        file,
        `workers: { w: { cwd: . } }\nsteps: [{ run: w, prompt: '${text}', outputs: { a: assistant_last_message } }]\n`,
      );
    await withFakeClaude(async () => {
      await prompt('hello');
      expect((await runWithCapture(() => runCli(['run', file]))).code).toBe(0);
      await prompt('{{ env.UMBEL_TEST_UNSET }}');
      const failed = await runWithCapture(() => runCli(['run', file]));
      expect(failed.code).toBe(2);
      expect(failed.stderr).toContain('UMBEL_TEST_UNSET is not set');
    });
  });
});

// ---------------------------------------------------------------------------
// -p mode
// ---------------------------------------------------------------------------

describe('cli — -p mode', () => {
  test('answers on stdout, as text or as json', async () => {
    await withFakeClaude(async () => {
      const text = await runWithCapture(() => runCli(['-p', 'hello', '--cwd', tmpDir]));
      expect(text).toMatchObject({ code: 0, stderr: '' });
      expect(text.stdout).toContain('Response to: hello');

      const json = await runWithCapture(() =>
        runCli(['-p', 'hello', '--cwd', tmpDir, '--output-format', 'json']),
      );
      const answer = JSON.parse(json.stdout) as { text: string; sessionName: string };
      expect(answer.text).toContain('Response to: hello');
      expect(answer.sessionName).toMatch(/^anon-/);
    });
  });

  // It once dropped all but the model and the tools, so an unattended prompt
  // waited on a permission nobody was there to give.
  test('launches its worker with every option spawn takes', async () => {
    await withFakeClaude(async (argvFile) => {
      const run = (...flags: string[]): Promise<{ code: number }> =>
        runWithCapture(() => runCli(['-p', 'hello', '--cwd', tmpDir, ...flags]));
      expect((await run('--unattended', '--model', 'opus', '--allowed-tools', 'Read')).code).toBe(
        0,
      );
      const argv = await readFile(argvFile, 'utf8');
      expect(argv).toContain('"defaultMode":"bypassPermissions"');
      expect(argv).toContain('--model\nopus\n');
      expect(argv).toContain('"allow":["Read"]');

      expect((await run('--permission-mode', 'plan')).code).toBe(0);
      expect(await readFile(argvFile, 'utf8')).toContain('plan');

      const elsewhere = await runWithCapture(() => runCli(['-p', 'hello', '--host', 'nowhere']));
      expect(elsewhere.code).toBe(2);
      expect(elsewhere.stderr).toContain('nowhere');
    });
  });

  test('-p with TTY stdin and no prompt exits 2', async () => {
    // Simulate TTY stdin to trigger exit-2 path (line 256-257 in cli.ts).
    // We temporarily set process.stdin.isTTY = true and provide no positional prompt.
    const origIsTTY = process.stdin.isTTY;
    (process.stdin as { isTTY: boolean | undefined }).isTTY = true;

    try {
      const { code, stderr } = await runWithCapture(() => runCli(['-p']));
      expect(code).toBe(2);
      expect(stderr).toContain('no prompt');
    } finally {
      (process.stdin as { isTTY: boolean | undefined }).isTTY = origIsTTY;
    }
  });
});
