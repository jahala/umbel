/**
 * A worker that asks for permission, driven the way umbel's own instructions
 * say: wait reports `input`, the caller answers with send, then waits again.
 *
 * On Claude Code 2.1.358 the answer landed and the command ran, while send
 * exited 1 after 11 s: an answer starts no turn, and send insisted on one. A
 * caller that trusts the exit code gave up on a healthy worker.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FAKE_CLAUDE = join(import.meta.dir, '../fixtures/fake-claude.sh');

const WORKERS: Array<{ name: string; env: Record<string, string>; root: string }> = [];

afterEach(async () => {
  await Promise.all(
    WORKERS.splice(0).map(async (w) => {
      await killSession(w.name, w.env).catch(() => undefined);
      await rm(w.root, { recursive: true, force: true });
    }),
  );
});

async function umbel(args: string[], env: Record<string, string>) {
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
  return { stdout, stderr, code };
}

async function askingWorker(tools = 'Bash', extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'umbel-ask-'));
  const state = join(root, 'state');
  const cwd = join(root, 'cwd');
  await Promise.all([mkdir(state), mkdir(cwd)]);
  const env = { UMBEL_STATE: state, UMBEL_CLAUDE_BIN: FAKE_CLAUDE };
  const name = `ask${randomBytes(4).toString('hex')}`;
  const fake = {
    FAKE_CLAUDE_JSONL_DIR: cwd,
    FAKE_CLAUDE_HOOK: join(state, 'hooks', 'stop.sh'),
    FAKE_CLAUDE_NOTIFY_HOOK: join(state, 'hooks', 'notify.sh'),
    FAKE_CLAUDE_ASK: tools,
    ...extra,
  };
  WORKERS.push({ name, env, root });
  const flags = Object.entries(fake).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
  const spawned = await umbel(['spawn', name, '--cwd', cwd, ...flags], env);
  expect(spawned).toMatchObject({ code: 0, stderr: '' });
  return { name, env };
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('the condition never held');
    await Bun.sleep(100);
  }
}

describe('a worker that asks for permission', () => {
  test('wait reports it, send answers it, and the turn reaches its stop', async () => {
    const w = await askingWorker();
    const sent = await umbel(['send', '--json', w.name, 'make a file'], w.env);
    const { sinceMtime } = JSON.parse(sent.stdout) as { sinceMtime: number };

    const asked = await umbel(['wait', '--json', w.name, '--timeout', '20s'], w.env);
    expect(JSON.parse(asked.stdout)).toMatchObject({ reason: 'input', inputReason: 'permission' });

    const answered = await umbel(['send', '--json', w.name, '1'], w.env);
    expect(answered).toMatchObject({ code: 0, stderr: '' });

    const done = await umbel(
      ['wait', '--json', w.name, '--since', String(sinceMtime), '--timeout', '20s'],
      w.env,
    );
    expect(JSON.parse(done.stdout)).toMatchObject({ reason: 'stop' });
  }, 60_000);

  // The prompt can be raised before the caller gets round to waiting. It is
  // still unanswered, so the wait says so at once instead of at its deadline.
  test('a prompt raised before the wait starts is reported, once', async () => {
    const w = await askingWorker();
    await umbel(['send', w.name, 'make a file'], w.env);
    const statusOf = async () => {
      const out = await umbel(['status', '--json', w.name], w.env);
      return (JSON.parse(out.stdout) as Array<{ state: string }>)[0]?.state;
    };
    await until(async () => (await statusOf()) === 'input');

    const first = await umbel(['wait', '--json', w.name, '--timeout', '10s'], w.env);
    expect(JSON.parse(first.stdout)).toMatchObject({ reason: 'input', inputReason: 'permission' });

    // Reported once. A caller whose person answers in the pane waits again and
    // must not be told about the same prompt forever.
    // Nor by claude's own reminder, which comes when nobody has answered.
    const second = await umbel(['wait', '--json', w.name, '--timeout', '3s'], w.env);
    expect(JSON.parse(second.stdout)).toMatchObject({ reason: 'timeout' });
  }, 60_000);

  test('an answered worker reads busy, not waiting for input', async () => {
    const w = await askingWorker();
    await umbel(['send', w.name, 'make a file'], w.env);
    await umbel(['wait', w.name, '--timeout', '20s'], w.env);
    await umbel(['send', w.name, '1'], w.env);
    const out = await umbel(['status', '--json', w.name], w.env);
    expect((JSON.parse(out.stdout) as Array<{ state: string }>)[0]?.state).not.toBe('input');
  }, 60_000);

  // claude queues its dialogs: the next one is up the moment the last is
  // answered. send typed an Enter after the answer, and that approved a command
  // nobody had seen (real 2.1.358, 2026-12-23).
  test('an answer answers one dialog and leaves the next one asking', async () => {
    const w = await askingWorker('Bash,Write');
    const wait = async () =>
      JSON.parse((await umbel(['wait', '--json', w.name, '--timeout', '20s'], w.env)).stdout);
    await umbel(['send', w.name, 'make a file'], w.env);
    expect(await wait()).toMatchObject({ reason: 'input', inputReason: 'permission' });

    await umbel(['send', w.name, '1'], w.env);
    const next = await wait();
    expect(next).toMatchObject({ reason: 'input', inputReason: 'permission' });
    expect(next.message).toContain('Write');
    const pane = await umbel(['capture', w.name], w.env);
    expect(pane.stdout).toContain('Bash answered: 1');
    expect(pane.stdout).not.toContain('Write answered');
  }, 60_000);

  // The dialog ignores words, and the Enter after them takes the highlighted
  // option: "no, do not" would approve the command.
  test('words are refused while a dialog of options is up, and nothing is typed', async () => {
    const w = await askingWorker();
    await umbel(['send', w.name, 'make a file'], w.env);
    await umbel(['wait', w.name, '--timeout', '20s'], w.env);

    const refused = await umbel(['send', w.name, 'no, do not'], w.env);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("must be one option's number");
    const pane = await umbel(['capture', w.name], w.env);
    expect(pane.stdout).not.toContain('answered');
  }, 60_000);

  test('a permission prompt says what it is for', async () => {
    const w = await askingWorker();
    await umbel(['send', w.name, 'make a file'], w.env);
    const asked = await umbel(['wait', '--json', w.name, '--timeout', '20s'], w.env);
    expect(JSON.parse(asked.stdout)).toMatchObject({
      inputReason: 'permission',
      message: 'Bash: touch a-file',
    });
  }, 60_000);

  // The report can come before the dialog is on the screen.
  test('an answer sent before the dialog has painted still answers it', async () => {
    const w = await askingWorker('Bash,Write', { FAKE_CLAUDE_DIALOG_MS: '2000' });
    await umbel(['send', w.name, 'make a file'], w.env);
    await umbel(['wait', w.name, '--timeout', '20s'], w.env);
    expect(await umbel(['send', w.name, '1'], w.env)).toMatchObject({ code: 0, stderr: '' });
    await umbel(['wait', w.name, '--timeout', '20s'], w.env);
    // Typed as text it would come with an Enter, which the next dialog takes.
    await Bun.sleep(3000);
    const pane = await umbel(['capture', w.name], w.env);
    expect(pane.stdout).toContain('Bash answered: 1');
    expect(pane.stdout).not.toContain('Write answered');
  }, 60_000);
});
