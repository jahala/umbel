import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { type FakeWorker, spawnWorker, trySpawnWorker } from '../support/fakes.ts';

// An agy worker, driven over its stream-json print mode (umbel#113), as a
// conductor sees it through the CLI. The pane runs the fake agy inside the
// stream wrapper: a prompt is typed as one JSON line, the stdout is the
// transcript, and each `result` line fires the stop hook.

const at = bench();

const spawnAgy = (flags: string[] = [], fake: Record<string, string> = {}) =>
  trySpawnWorker(at, { provider: 'agy', flags, fake });

const readOf = async (w: FakeWorker): Promise<string> =>
  (await umbel(['read', w.name], w.env)).stdout;

async function answerTo(w: FakeWorker, prompt: string): Promise<string> {
  const waited = await turn(w.name, prompt, w.env);
  expect(waited.code).toBe(0);
  expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });
  return (await readOf(w)).trimEnd();
}

describe('umbel with --provider agy', () => {
  test('spawn launches agy in stream-json print mode, in the worker cwd, unattended', async () => {
    const argsLog = join(at.root, 'args.log');
    await spawnWorker(at, {
      provider: 'agy',
      flags: ['--unattended'],
      fake: { FAKE_AGY_ARGS_LOG: argsLog },
    });
    const argv = (await readFile(argsLog, 'utf8')).split('\n').slice(0, -1);
    expect(argv).toContain('--dangerously-skip-permissions');
    expect(argv[argv.indexOf('--add-dir') + 1]).toBe(at.cwd);
    expect(argv[argv.indexOf('--input-format') + 1]).toBe('stream-json');
    expect(argv[argv.indexOf('--output-format') + 1]).toBe('stream-json');
    expect(argv.at(-1)).toBe('-p=');
  });

  test('a long multi-line prompt reaches agy whole, and read returns the turn it ended', async () => {
    const worker = await spawnWorker(at, { provider: 'agy' });
    const prompt = `Review this "diff":\n${'x'.repeat(3000)}\nand say ok.`;

    expect(await answerTo(worker, prompt)).toBe(`fake agy reply: ${prompt}`);
    expect(await answerTo(worker, 'second')).toBe('fake agy reply: second');

    const actions = await umbel(['actions', '--json', worker.name], worker.env);
    expect(actions.code).toBe(0);
    const manifest = JSON.parse(actions.stdout) as { bashCommands: string[]; turnCount: number };
    expect(manifest.turnCount).toBe(2);
    expect(manifest.bashCommands).toEqual(['pwd', 'pwd']);
  });

  test('a turn agy ends with an error is a failure that names it, and read returns it', async () => {
    const worker = await spawnWorker(at, { provider: 'agy', fake: { FAKE_AGY_ERROR: '1' } });

    const waited = await turn(worker.name, 'go', worker.env);
    expect(waited.code).toBe(122);
    expect(JSON.parse(waited.stdout)).toMatchObject({
      reason: 'provider-error',
      message: 'fake agy failure',
    });
    expect(await readOf(worker)).toContain('fake agy failure');
  });

  test('spawn refuses an agy that opens on its sign-in screen, with exit 126', async () => {
    const { spawned } = await spawnAgy([], { FAKE_AGY_SIGN_IN: '1' });

    expect(spawned.code).toBe(126);
    expect(spawned.stderr).toContain('Authentication required. Please visit the URL to log in:');
  });

  test('spawn refuses a --model agy does not list, with exit 2, and accepts one it does', async () => {
    const refused = await spawnAgy(['--model', 'no-such-model']);
    expect(refused.spawned.code).toBe(2);
    expect(refused.spawned.stderr).toContain('fake-agy-flash');

    const accepted = await spawnAgy(['--model', 'fake-agy-pro']);
    expect(accepted.spawned.stderr).toBe('');
    expect(accepted.spawned.code).toBe(0);
  });
});
