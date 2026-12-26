import { beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionDir } from '../../src/adapters/state/index.ts';
import { ModelListUnavailableError, ModelUnknownError } from '../../src/core/errors.ts';
import { OpenCodeProvider } from '../../src/core/providers/opencode.ts';
import { checkModel } from '../../src/operations/spawn/check-model.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { FAKE, linesOf, spawnFake } from '../support/fakes.ts';
import { hasSession } from '../support/tmux.ts';

/**
 * A --model opencode does not list refuses the spawn before a worker exists
 * (umbel#53).
 *
 * opencode falls back to another provider when the requested model is
 * unknown, so a request for a free local model could silently become a paid
 * remote one. spawn consults `opencode models` on the same binary the launch
 * uses, and refuses an unlisted model before the session dir or tmux are touched. Drives the real spawn operation and the real CLI
 * face against fake-opencode.sh, whose `models` verb prints a fixed list;
 * XDG_CONFIG_HOME and UMBEL_STATE live under a tmp dir.
 */
// What fake-opencode.sh `models` prints.
const LISTED = ['opencode/big-pickle', 'ollama/some-model'];

const at = bench();
const name = 'worker';
let xdg = '';

beforeEach(() => {
  xdg = join(at.root, 'xdg');
});

const spawnOn = (model: string, fake: Record<string, string> = {}) =>
  spawnFake(at, {
    name,
    provider: 'opencode',
    model,
    env: { XDG_CONFIG_HOME: xdg, ...fake },
  });

const refusalOf = (spawning: Promise<unknown>): Promise<unknown> =>
  spawning.then(
    () => undefined,
    (err: unknown) => err,
  );

// Nothing of a refused worker may exist, and the user's opencode config is not made
// for them. umbel's own plugin is there by then: `opencode models` loads it.
async function expectNothingCreated(): Promise<void> {
  expect(await hasSession(name)).toBe(false);
  expect(existsSync(sessionDir(name, at.env))).toBe(false);
  expect(existsSync(join(xdg, 'opencode', 'opencode.jsonc'))).toBe(false);
}

describe('spawn --provider opencode --model', () => {
  test('a model opencode does not list rejects with ModelUnknownError and creates nothing', async () => {
    const refused = await refusalOf(spawnOn('ollama/qwen3-coder'));
    expect(refused).toBeInstanceOf(ModelUnknownError);
    expect(refused).toMatchObject({ model: 'ollama/qwen3-coder', listed: LISTED });
    for (const id of ['ollama/qwen3-coder', ...LISTED]) {
      expect((refused as Error).message).toContain(id);
    }
    await expectNothingCreated();
  });

  test('a listed model launches the worker with -m <model>', async () => {
    const argv = join(at.root, 'argv');
    const session = await spawnOn('ollama/some-model', { FAKE_OPENCODE_ARGV: argv });
    expect(session.model).toBe('ollama/some-model');
    expect(await hasSession(name)).toBe(true);
    expect((await linesOf(argv)).join(' ')).toContain('-m ollama/some-model');
  });

  test('the probe runs with the launch env, so a model only that env makes visible is accepted', async () => {
    const model = 'lmstudio/local-only';
    expect((await spawnOn(model, { FAKE_OPENCODE_MODELS_EXTRA: model })).model).toBe(model);
    expect(await hasSession(name)).toBe(true);
  });

  test('a probe that fails refuses the spawn with its stderr and creates nothing', async () => {
    const calls = join(at.root, 'calls');
    const refused = await refusalOf(
      spawnOn('opencode/big-pickle', {
        FAKE_OPENCODE_MODELS_EXIT: '3',
        FAKE_OPENCODE_MODELS_CALLS: calls,
      }),
    );
    expect(refused).toBeInstanceOf(ModelListUnavailableError);
    expect((refused as Error).message).toContain('model catalogue unavailable');
    // Only a locked database is retried; any other probe failure stands.
    expect(await linesOf(calls)).toHaveLength(1);
    await expectNothingCreated();
  });

  test('a locked model database is retried until the probe answers', async () => {
    const locks = join(at.root, 'locks');
    await writeFile(locks, '2');
    await spawnOn('ollama/some-model', { FAKE_OPENCODE_MODELS_LOCKED: locks });
    expect(await hasSession(name)).toBe(true);
    expect((await readFile(locks, 'utf8')).trim()).toBe('0');
  });

  test('a lock that never clears fails the spawn after a bounded number of attempts', async () => {
    const [locks, calls] = [join(at.root, 'locks'), join(at.root, 'calls')];
    await writeFile(locks, '99');
    const refused = await refusalOf(
      spawnOn('opencode/big-pickle', {
        FAKE_OPENCODE_MODELS_LOCKED: locks,
        FAKE_OPENCODE_MODELS_CALLS: calls,
      }),
    );
    expect(refused).toBeInstanceOf(ModelListUnavailableError);
    expect((refused as Error).message).toContain('database is locked');
    // One attempt plus four bounded retries: a lock that never clears ends
    // the spawn instead of hanging it.
    expect(await linesOf(calls)).toHaveLength(5);
    await expectNothingCreated();
  });

  // opencode 1.18 took 12 to 16 seconds to print its list on an idle machine, so
  // a limit of ten refused every spawn that named a model.
  test('a list that takes as long as opencode takes is waited for', async () => {
    const seconds = 16;
    const run = async (_: readonly string[], opts?: { timeoutMs?: number }): Promise<string> => {
      if ((opts?.timeoutMs ?? 0) < seconds * 1000) throw new Error('did not answer in time');
      return LISTED.join('\n');
    };
    const checked = checkModel({ exec: { run } }, OpenCodeProvider, {
      bin: 'opencode',
      model: 'opencode/big-pickle',
      cwd: '/',
      env: {},
    });
    await expect(checked).resolves.toBeUndefined();
  });

  test('umbel spawn exits 2 naming the model and the listed ids, with no session', async () => {
    const asked = ['--provider', 'opencode', '--model', 'ollama/qwen3-coder'];
    const { code, stderr } = await umbelHere(['spawn', name, '--cwd', at.cwd, ...asked], {
      ...at.env,
      XDG_CONFIG_HOME: xdg,
      UMBEL_CLAUDE_BIN: FAKE.opencode,
    });
    expect(code).toBe(2);
    for (const id of ['ollama/qwen3-coder', ...LISTED]) expect(stderr).toContain(id);
    await expectNothingCreated();
  });
});
