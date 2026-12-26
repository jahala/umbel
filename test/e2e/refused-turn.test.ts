import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A turn claude's provider refused ends with no stop. Its StopFailure hook says so
// at once, and what it says decides the reason: a person has to act, or trying
// again may work (umbel#75, umbel#129, umbel#204, umbel#207). Each payload is one
// that 2.1.358 sent.

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FIXTURES = join(import.meta.dir, '../fixtures');
const recorded = (name: string): string => join(FIXTURES, 'refused', `claude-2.1.358-${name}.json`);

let root = '';
let env: Record<string, string> = {};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'umbel-refused-'));
  await mkdir(join(root, 'cwd'));
  env = {
    UMBEL_STATE: join(root, 'state'),
    UMBEL_CLAUDE_BIN: join(FIXTURES, 'fake-claude.sh'),
    FAKE_CLAUDE_JSONL_DIR: join(root, 'transcripts'),
    FAKE_CLAUDE_HOOK: join(root, 'state', 'hooks', 'stop.sh'),
  };
});

afterEach(async () => {
  await umbel(['kill', 'refused']);
  await rm(root, { recursive: true, force: true });
});

async function umbel(args: string[]) {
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

async function started(fake: Record<string, string>): Promise<void> {
  Object.assign(env, fake);
  const names = ['FAKE_CLAUDE_JSONL_DIR', 'FAKE_CLAUDE_HOOK', ...Object.keys(fake)];
  const args = ['spawn', 'refused', '--cwd', join(root, 'cwd')];
  expect((await umbel([...args, ...names.flatMap((n) => ['--env', n])])).code).toBe(0);
  expect((await umbel(['send', 'refused', 'go'])).code).toBe(0);
}

async function waited(timeout = '20s') {
  const { stdout, code } = await umbel(['wait', 'refused', '--json', '--timeout', timeout]);
  const { reason, inputReason, message } = JSON.parse(stdout);
  return { code, reason, inputReason, message };
}

describe('a turn the provider of claude refused', () => {
  test.each([
    [
      'usage-limit',
      { code: 126, reason: 'input', inputReason: 'idle' },
      "You've hit your limit · resets 7:35pm (Europe/Oslo)",
    ],
    [
      '402',
      { code: 126, reason: 'input', inputReason: 'idle' },
      'API Error: 402 Insufficient Balance',
    ],
    [
      'signed-out',
      { code: 126, reason: 'input', inputReason: 'sign-in' },
      'claude is asking a person to sign in: "Not logged in · Please run /login"',
    ],
    ['500', { code: 122, reason: 'provider-error', inputReason: undefined }, 'API Error: 500'],
    [
      'no-model',
      { code: 122, reason: 'provider-error', inputReason: undefined },
      "There's an issue with the selected model",
    ],
  ])(
    '%s ends the wait at once, for the reason a caller can act on',
    async (name, how, words) => {
      await started({ FAKE_CLAUDE_REFUSED: recorded(name) });
      const { message, ...rest } = await waited();
      expect(rest).toEqual(how);
      expect(message).toStartWith(words);
    },
    60_000,
  );

  // claude's idle notification follows a minute later, and says nothing of it.
  test('is still what a later look finds, after the idle notification', async () => {
    await started({ FAKE_CLAUDE_REFUSED: recorded('500') });
    await waited();
    await Bun.sleep(1500);
    expect(await waited()).toMatchObject({ code: 122, reason: 'provider-error' });
    const [entry] = JSON.parse((await umbel(['status', 'refused', '--json'])).stdout);
    expect(entry).toMatchObject({ state: 'idle', needsInput: false });
  }, 60_000);

  // The Agent tool hands the refusal to the main turn, which goes on.
  test('is not the turn of the worker when a helper of it was refused', async () => {
    await started({ FAKE_CLAUDE_HELPER_REFUSED: recorded('helper'), FAKE_CLAUDE_DELAY: '1500' });
    expect(await waited()).toMatchObject({ code: 0, reason: 'stop' });
  }, 60_000);
});
