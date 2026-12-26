import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kill } from '../../src/operations/cleanup/kill.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { read } from '../../src/operations/views/read.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';

// A gemini worker from start to answer, over a fake in the recorded shape of
// 0.46.0: hooks only from the file umbel points it at, and its own records.

const FAKE = join(import.meta.dir, '../fixtures/fake-gemini.sh');
const PROJECT_SETTINGS = '{"theme":"the project\'s own"}\n';

let dir = '';
let started: Array<{ name: string; env: Record<string, string> }> = [];

afterEach(async () => {
  for (const worker of started) await kill({ ...worker, purge: true }).catch(() => undefined);
  started = [];
  await rm(dir, { recursive: true, force: true });
});

async function worker(extra: Record<string, string> = {}): Promise<{
  name: string;
  env: Record<string, string>;
  settings: string;
}> {
  dir = await mkdtemp(join(tmpdir(), 'umbel-gemini-'));
  const cwd = join(dir, 'project');
  const settings = join(cwd, '.gemini/settings.json');
  await mkdir(join(cwd, '.gemini'), { recursive: true });
  await writeFile(settings, PROJECT_SETTINGS);
  const name = `g${randomBytes(4).toString('hex')}`;
  const env = { UMBEL_STATE: join(dir, 'state') };
  started.push({ name, env });
  await spawn({
    name,
    cwd,
    provider: 'gemini',
    bin: FAKE,
    env: { ...env, FAKE_GEMINI_TRANSCRIPT_DIR: join(dir, 'chats'), ...extra },
  });
  return { name, env, settings };
}

async function turn(name: string, env: Record<string, string>, prompt: string): Promise<string> {
  const { sinceMtime } = await send({ name, prompt, env });
  await waitFor({ name, sinceMtime, timeoutMs: 30_000, env });
  return (await read({ name, env })).text;
}

describe('a gemini worker', () => {
  test('answers turn after turn', async () => {
    const { name, env } = await worker();
    expect(await turn(name, env, 'what is 2+2')).toBe('Response to: what is 2+2');
    expect(await turn(name, env, 'and 3+3')).toBe('Response to: and 3+3');
  }, 90_000);

  // On the real CLI a prompt typed between the two was lost (0.46.0, 2026-12-24).
  test('is started once it takes prompts, which is later than its input box shows', async () => {
    const { name, env } = await worker({ FAKE_GEMINI_START_S: '4' });
    expect(await turn(name, env, 'hello')).toBe('Response to: hello');
  }, 60_000);

  test("leaves the project's own gemini settings as they were, alive and killed", async () => {
    const { name, env, settings } = await worker();
    expect(await readFile(settings, 'utf8')).toBe(PROJECT_SETTINGS);
    await kill({ name, env });
    expect(await readFile(settings, 'utf8')).toBe(PROJECT_SETTINGS);
  }, 60_000);

  test('a turn the API refused fails the wait with the reason it gave', async () => {
    const { name, env } = await worker({ FAKE_GEMINI_REFUSE: 'You exceeded your quota.' });
    const { sinceMtime } = await send({ name, prompt: 'hello', env });
    expect(await waitFor({ name, sinceMtime, timeoutMs: 30_000, env })).toMatchObject({
      stopped: false,
      reason: 'provider-error',
      message: 'You exceeded your quota.',
    });
  }, 60_000);
});
