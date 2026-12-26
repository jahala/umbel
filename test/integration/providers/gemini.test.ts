import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { kill } from '../../../src/operations/cleanup/kill.ts';
import { send } from '../../../src/operations/send/send.ts';
import { read } from '../../../src/operations/views/read.ts';
import { waitFor } from '../../../src/operations/wait/wait.ts';
import { bench } from '../../support/bench.ts';
import { spawnFake } from '../../support/fakes.ts';

// A gemini worker from start to answer, over a fake in the recorded shape of
// 0.46.0: hooks only from the file umbel points it at, and its own records.

const at = bench();

const geminiWorker = async (fake: Record<string, string> = {}): Promise<string> =>
  (await spawnFake(at, { provider: 'gemini', env: fake })).name;

async function answerTo(name: string, prompt: string): Promise<string> {
  const { env } = at;
  const { sinceMtime } = await send({ name, prompt, env });
  await waitFor({ name, sinceMtime, timeoutMs: 30_000, env });
  return (await read({ name, env })).text;
}

describe('a gemini worker', () => {
  test('answers turn after turn', async () => {
    const name = await geminiWorker();
    expect(await answerTo(name, 'what is 2+2')).toBe('Response to: what is 2+2');
    expect(await answerTo(name, 'and 3+3')).toBe('Response to: and 3+3');
  });

  // On the real CLI a prompt typed between the two was lost (0.46.0, 2026-12-24).
  test('is started once it takes prompts, which is later than its input box shows', async () => {
    const name = await geminiWorker({ FAKE_GEMINI_START_S: '4' });
    expect(await answerTo(name, 'hello')).toBe('Response to: hello');
  });

  test("leaves the project's own gemini settings as they were, alive and killed", async () => {
    const settings = join(at.cwd, '.gemini/settings.json');
    const own = '{"theme":"the project\'s own"}\n';
    await mkdir(join(at.cwd, '.gemini'));
    await writeFile(settings, own);
    const name = await geminiWorker();
    expect(await readFile(settings, 'utf8')).toBe(own);
    await kill({ name, env: at.env });
    expect(await readFile(settings, 'utf8')).toBe(own);
  });

  test('a turn the API refused fails the wait with the reason it gave', async () => {
    const name = await geminiWorker({ FAKE_GEMINI_REFUSE: 'You exceeded your quota.' });
    const { sinceMtime } = await send({ name, prompt: 'hello', env: at.env });
    expect(await waitFor({ name, sinceMtime, timeoutMs: 30_000, env: at.env })).toMatchObject({
      stopped: false,
      reason: 'provider-error',
      message: 'You exceeded your quota.',
    });
  });
});
