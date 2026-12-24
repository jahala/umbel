/**
 * jahala/umbel#121 end to end: the first claude prompt sent after spawn lands,
 * or the send fails.
 *
 * Claude Code 2.1.306 against a custom endpoint was still busy with startup
 * work when spawn's readiness check returned. A prompt typed at that moment and
 * submitted with no pause could lose its Enter: the whole prompt sat in the
 * input box and no turn started, while `send` reported success. The fake
 * reproduces the lost Enter with FAKE_CLAUDE_IGNORE_FIRST_ENTER, and claude's
 * UserPromptSubmit hook touches events/turn-start when a submitted prompt starts
 * a turn.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FAKE_CLAUDE = join(import.meta.dir, '..', 'fixtures', 'fake-claude.sh');
const RUN_ID = randomBytes(4).toString('hex');

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], env: Record<string, string>): Promise<RunResult> {
  const proc = Bun.spawn(['bun', 'run', MAIN, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code: code ?? 1, stdout, stderr };
}

interface Worker {
  name: string;
  env: Record<string, string>;
  root: string;
}

const CREATED: Worker[] = [];

afterEach(async () => {
  await Promise.all(
    CREATED.splice(0).map(async (w) => {
      await killSession(w.name, w.env).catch(() => undefined);
      await rm(w.root, { recursive: true, force: true });
    }),
  );
});

async function spawnClaude(fakeEnv: Record<string, string>): Promise<Worker> {
  const root = await mkdtemp(join(tmpdir(), 'umbel-cl-first-'));
  const state = join(root, 'state');
  const cwd = join(root, 'cwd');
  await Promise.all([mkdir(state), mkdir(cwd)]);
  const name = `c${RUN_ID}${CREATED.length}`;
  const env: Record<string, string> = {
    UMBEL_STATE: state,
    UMBEL_CLAUDE_BIN: FAKE_CLAUDE,
  };
  const fake: Record<string, string> = {
    FAKE_CLAUDE_JSONL_DIR: cwd,
    FAKE_CLAUDE_HOOK: join(state, 'hooks', 'stop.sh'),
    ...fakeEnv,
  };
  const envFlags = Object.entries(fake).flatMap(([k, v]) => ['--env', `${k}=${v}`]);

  const spawned = await runCli(
    ['spawn', '--provider', 'claude', '--name', name, '--cwd', cwd, ...envFlags],
    env,
  );
  expect(spawned.stderr).toBe('');
  expect(spawned.code).toBe(0);
  const worker = { name, env, root };
  CREATED.push(worker);
  return worker;
}

describe('umbel spawn/send with claude — the first prompt lands, or the send fails', () => {
  test('the first send right after spawn exits 0 and its turn reaches stop', async () => {
    const w = await spawnClaude({});

    const sent = await runCli(['send', '--json', w.name, 'say hello'], w.env);
    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
    const { sinceMtime } = JSON.parse(sent.stdout) as { sinceMtime: number };

    const waited = await runCli(
      ['wait', '--json', '--since', String(sinceMtime), '--timeout', '20s', w.name],
      w.env,
    );
    expect(JSON.parse(waited.stdout.trim())).toMatchObject({ reason: 'stop' });
    expect(waited.code).toBe(0);
  }, 60_000);

  test('a first prompt whose Enter is lost makes send exit 1 naming the worker, never 0', async () => {
    const w = await spawnClaude({ FAKE_CLAUDE_IGNORE_FIRST_ENTER: '1' });

    const sent = await runCli(['send', w.name, 'say hello'], w.env);

    expect(sent.code).toBe(1);
    expect(sent.stdout).toBe('');
    expect(sent.stderr).toContain(w.name);
    expect(sent.stderr).toMatch(/turn/i);
  }, 60_000);

  test('a lost first prompt does not stop the second send from landing', async () => {
    const w = await spawnClaude({ FAKE_CLAUDE_IGNORE_FIRST_ENTER: '1' });

    const first = await runCli(['send', w.name, 'this one is lost'], w.env);
    expect(first.code).toBe(1);

    const second = await runCli(['send', '--json', w.name, 'this one lands'], w.env);
    expect(second.stderr).toBe('');
    expect(second.code).toBe(0);
    const { sinceMtime } = JSON.parse(second.stdout) as { sinceMtime: number };

    const waited = await runCli(
      ['wait', '--json', '--since', String(sinceMtime), '--timeout', '20s', w.name],
      w.env,
    );
    expect(JSON.parse(waited.stdout.trim())).toMatchObject({ reason: 'stop' });
  }, 60_000);

  // Seen on 2.1.358: the prompt sat in the input box because its Enter landed
  // during startup. The text is on the screen, so pressing Enter again sends it.
  test('a prompt held in the input box is submitted again and its turn runs', async () => {
    const w = await spawnClaude({ FAKE_CLAUDE_HOLD_ENTERS: '2' });

    const sent = await runCli(['send', '--json', w.name, 'say hello'], w.env);
    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
    const { sinceMtime } = JSON.parse(sent.stdout) as { sinceMtime: number };

    const waited = await runCli(
      ['wait', '--json', '--since', String(sinceMtime), '--timeout', '20s', w.name],
      w.env,
    );
    expect(JSON.parse(waited.stdout.trim())).toMatchObject({ reason: 'stop' });
    const read = await runCli(['read', w.name], w.env);
    expect(read.stdout).toContain('Response to: say hello');
  }, 60_000);

  // Also 2.1.358: the turn was running, and the hook that reports it had not run
  // yet. Calling that a lost prompt makes a caller send it twice.
  test('a turn the screen shows running counts as started before its hook reports', async () => {
    const w = await spawnClaude({ FAKE_CLAUDE_NO_TURN_START: '1', FAKE_CLAUDE_DELAY: '4000' });

    const sent = await runCli(['send', '--json', w.name, 'say hello'], w.env);
    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
  }, 60_000);

  // A worker records the turn-start signal it was launched with. One spawned by
  // an older umbel has no UserPromptSubmit hook, so checking it for a signal it
  // never sends would fail every send to a healthy, long-lived worker.
  test('send checks the signal the worker was launched with, not the one claude has today', async () => {
    const w = await spawnClaude({ FAKE_CLAUDE_IGNORE_FIRST_ENTER: '1' });
    const metaPath = join(w.env.UMBEL_STATE ?? '', 'sessions', w.name, 'meta.json');
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
    expect(meta.turnStartEvent).toBe('turn-start');

    delete meta.turnStartEvent;
    await writeFile(metaPath, JSON.stringify(meta));
    const sent = await runCli(['send', w.name, 'unchecked, as before'], w.env);

    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
  }, 60_000);
});
