import { afterEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// codex fires no hook for a turn its provider refused, so a wait held to its
// deadline and then said nothing of the usage limit it had met. The transcript
// says it, and the CLI must: exit 122 with codex's own line, at once, and
// nothing of it once the next turn has gone well.

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FIXTURES = join(import.meta.dir, '..', 'fixtures');
const NAME = `f${randomBytes(4).toString('hex')}`;

let env: Record<string, string> = {};

async function umbel(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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
  return { code, stdout, stderr };
}

afterEach(async () => {
  await umbel('kill', NAME);
});

async function turn(prompt: string) {
  const sent = await umbel('send', '--json', NAME, prompt);
  expect(sent.code).toBe(0);
  const { sinceMtime } = JSON.parse(sent.stdout) as { sinceMtime: number };
  const waited = await umbel(
    'wait',
    '--json',
    '--since',
    String(sinceMtime),
    '--timeout',
    '45s',
    NAME,
  );
  return {
    code: waited.code,
    ...(JSON.parse(waited.stdout) as { reason: string; message?: string }),
  };
}

test('a turn codex refused ends the wait with its reason, and the next turn is its own', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'umbel-failed-turn-')));
  const [cwd, codexHome] = [join(root, 'cwd'), join(root, 'codex-home')];
  await Promise.all([mkdir(cwd), mkdir(codexHome), mkdir(join(root, 'state'))]);
  await writeFile(join(codexHome, 'auth.json'), '{"OPENAI_API_KEY":"fake"}');
  env = {
    UMBEL_STATE: join(root, 'state'),
    HOME: root,
    CODEX_HOME: codexHome,
    UMBEL_CLAUDE_BIN: join(FIXTURES, 'fake-codex.sh'),
  };
  const recorded = join(FIXTURES, 'error', 'codex-0.154-limit-rollout.jsonl');
  const flags = ['--provider', 'codex', '--env', `FAKE_CODEX_FAILED_TURN=${recorded}`];
  const spawned = await umbel('spawn', '--name', NAME, '--cwd', cwd, ...flags);
  expect(spawned.stderr).toBe('');
  expect(spawned.code).toBe(0);

  const refused = await turn('one');
  expect(refused.reason).toBe('provider-error');
  expect(refused.code).toBe(122);
  expect(refused.message).toContain("You've hit your usage limit.");
  expect(refused.message).toContain('try again at Dec 25th, 2026 12:37 AM');

  // Its turn is over, so it is not busy.
  const listed = await umbel('status', '--json', NAME);
  expect(listed.stdout).toContain('"state":"idle"');

  const answered = await turn('two');
  expect(answered.reason).toBe('stop');
  expect(answered.code).toBe(0);
  expect((await umbel('read', NAME)).stdout).toContain('Response to: two');
}, 120_000);
