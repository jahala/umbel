/**
 * claude can open a notice of its own over the first prompt: "Autocompact now
 * defaults to 400k tokens". The prompt waits behind it until it closes, nobody is
 * there to close it, and the send failed without a word about why (umbel#206).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FIXTURES = join(import.meta.dir, '../fixtures');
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

async function workerWithNotice(extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'umbel-notice-'));
  const state = join(root, 'state');
  const cwd = join(root, 'cwd');
  await Promise.all([mkdir(state), mkdir(cwd)]);
  const env = { UMBEL_STATE: state, UMBEL_CLAUDE_BIN: join(FIXTURES, 'fake-claude.sh') };
  const name = `note${randomBytes(4).toString('hex')}`;
  WORKERS.push({ name, env, root });
  const fake = {
    FAKE_CLAUDE_JSONL_DIR: cwd,
    FAKE_CLAUDE_HOOK: join(state, 'hooks', 'stop.sh'),
    FAKE_CLAUDE_NOTICE: join(FIXTURES, 'notice/claude-2.1.358-autocompact.txt'),
    ...extra,
  };
  const flags = Object.entries(fake).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
  expect(await umbel(['spawn', name, '--cwd', cwd, ...flags], env)).toMatchObject({ code: 0 });
  return { name, env };
}

describe('a notice claude opens over the first prompt', () => {
  test('is closed without a choice, and the prompt goes in', async () => {
    const { name, env } = await workerWithNotice();
    expect(await umbel(['send', name, 'say hello'], env)).toMatchObject({ code: 0, stderr: '' });
    expect(await umbel(['wait', name, '--timeout', '30s'], env)).toMatchObject({ code: 0 });
    expect((await umbel(['read', name], env)).stdout).toContain('say hello');
  });

  test('that stays open fails the send with what is on the screen', async () => {
    const { name, env } = await workerWithNotice({ FAKE_CLAUDE_NOTICE_STUCK: '1' });
    const sent = await umbel(['send', name, 'say hello'], env);
    expect(sent.code).toBe(1);
    expect(sent.stderr).toContain('no turn began');
    expect(sent.stderr).toContain('Autocompact now defaults to 400k tokens');
  });
});
