/**
 * A worker that reads a .env file or prints a token puts it in its output. The
 * CLI's own transcript belongs to the CLI. What umbel writes down of that output
 * must never hold the secret (umbel#82, jahala/plotplot contracts/redaction.md).
 *
 * Each test has a worker show a made-up key, then reads every file umbel wrote.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';
import { filesWithTheSecret, PLANTED_SECRET } from '../support/secret.ts';

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FIXTURES = join(import.meta.dir, '../fixtures');

const WORKERS: Array<{ name: string; env: Record<string, string> }> = [];
const ROOTS: string[] = [];

afterEach(async () => {
  await Promise.all(
    WORKERS.splice(0).map((w) => killSession(w.name, w.env).catch(() => undefined)),
  );
  await Promise.all(ROOTS.splice(0).map((root) => rm(root, { recursive: true, force: true })));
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

async function place(bin: string) {
  const root = await mkdtemp(join(tmpdir(), 'umbel-secret-'));
  ROOTS.push(root);
  const state = join(root, 'state');
  const cwd = join(root, 'cwd');
  await Promise.all([mkdir(state), mkdir(cwd)]);
  return { state, cwd, env: { UMBEL_STATE: state, UMBEL_CLAUDE_BIN: join(FIXTURES, bin) } };
}

const claudeEnv = (state: string, cwd: string): Record<string, string> => ({
  FAKE_CLAUDE_JSONL_DIR: cwd,
  FAKE_CLAUDE_HOOK: join(state, 'hooks', 'stop.sh'),
  FAKE_CLAUDE_NOTIFY_HOOK: join(state, 'hooks', 'notify.sh'),
});

async function worker(bin: string, flags: string[], fake: (state: string, cwd: string) => object) {
  const at = await place(bin);
  const name = `sec${randomBytes(4).toString('hex')}`;
  WORKERS.push({ name, env: at.env });
  const vars = Object.entries(fake(at.state, at.cwd)).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
  const spawned = await umbel(['spawn', name, '--cwd', at.cwd, ...flags, ...vars], at.env);
  expect(spawned).toMatchObject({ code: 0, stderr: '' });
  return { ...at, name };
}

describe('a secret a worker shows', () => {
  test('is not in the last screen kept of it', async () => {
    const w = await worker('fake-claude.sh', [], claudeEnv);
    await umbel(['send', w.name, `print the key ${PLANTED_SECRET} and stop`], w.env);
    expect(await umbel(['wait', w.name, '--timeout', '30s'], w.env)).toMatchObject({ code: 0 });
    // The key is on the screen, so the record of that screen is what is tested.
    expect((await umbel(['capture', w.name], w.env)).stdout).toContain('sk-ant-');
    expect(await umbel(['kill', w.name], w.env)).toMatchObject({ code: 0 });

    const dead = await readFile(join(w.state, 'sessions', w.name, 'events', 'dead'), 'utf8');
    expect(dead).toContain('[REDACTED]');
    expect(await filesWithTheSecret(w.state)).toEqual([]);
  });

  test('is not in the record of what a permission prompt asks', async () => {
    const w = await worker('fake-claude.sh', [], (state, cwd) => ({
      ...claudeEnv(state, cwd),
      FAKE_CLAUDE_ASK: 'Bash',
      FAKE_CLAUDE_ASK_COMMAND: `curl -H "x-api-key: ${PLANTED_SECRET}" https://api.test`,
    }));
    await umbel(['send', w.name, 'call the api'], w.env);
    const asked = await umbel(['wait', w.name, '--timeout', '30s', '--json'], w.env);
    expect(asked.code).toBe(126);
    // The caller still reads what the worker wants to do.
    expect(JSON.parse(asked.stdout)).toMatchObject({
      message: 'Bash: curl -H "x-api-key: [REDACTED]" https://api.test',
    });
    expect(await filesWithTheSecret(w.state)).toEqual([]);
  });

  test('is not in the transcript umbel keeps for agy', async () => {
    const w = await worker('fake-agy.sh', ['--provider', 'agy'], () => ({}));
    await umbel(['send', w.name, `the key is ${PLANTED_SECRET}`], w.env);
    expect(await umbel(['wait', w.name, '--timeout', '30s'], w.env)).toMatchObject({ code: 0 });
    expect((await umbel(['read', w.name], w.env)).stdout.trim()).toBe(
      'fake agy reply: the key is [REDACTED]',
    );
    expect(await filesWithTheSecret(w.state)).toEqual([]);
  });

  test('is not in the files a workflow leaves', async () => {
    const at = await place('fake-agy.sh');
    const file = join(at.cwd, 'flow.yaml');
    await writeFile(
      file,
      [
        'workers:',
        `  one: { provider: agy, cwd: ${at.cwd} }`,
        `  two: { provider: agy, cwd: ${at.cwd} }`,
        'steps:',
        '  - run: one',
        `    prompt: the key is ${PLANTED_SECRET}`,
        '    outputs: { answer: assistant_last_message }',
        '  - run: two',
        '    needs: [one]',
        '    prompt: pass on {{ steps.one.outputs.answer }}',
        '    outputs: { answer: assistant_last_message }',
        '',
      ].join('\n'),
    );
    expect(await umbel(['run', file], at.env)).toMatchObject({ code: 0 });
    expect(await filesWithTheSecret(at.state)).toEqual([]);
  });
});
