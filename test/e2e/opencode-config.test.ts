/**
 * `umbel spawn --provider opencode` through the CLI, against fake-opencode.sh
 * (its `models` verb lists opencode/big-pickle and ollama/some-model): the
 * user's config survives (umbel#53), and so does their choice of model.
 */
import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import plugin from '../../src/core/providers/opencode-plugin.js' with { type: 'text' };
import { bench } from '../support/bench.ts';
import { umbel } from '../support/cli.ts';
import { type FakeSpawn, linesOf, trySpawnWorker } from '../support/fakes.ts';
import { hasSession } from '../support/tmux.ts';

const at = bench();

const CONFIG = `{
  // this comment is legal JSONC and accepted by opencode
  "plugin": ["npm-plugin",],
  "provider": { "ollama": { "options": { "baseURL": "http://localhost:11434/v1" } } }
}
`;

const configPath = (): string => join(at.root, 'xdg/opencode/opencode.jsonc');
const pluginPath = (): string => join(at.root, 'xdg/opencode/plugin/opencode-stop.ts');

// Spawns opencode for a person whose config folder holds CONFIG and no plugin yet.
async function spawnOpencode(how: FakeSpawn = {}) {
  const xdg = join(at.root, 'xdg');
  await mkdir(join(xdg, 'opencode'), { recursive: true });
  await writeFile(configPath(), CONFIG);
  return await trySpawnWorker(at, {
    ...how,
    provider: 'opencode',
    env: { XDG_CONFIG_HOME: xdg },
  });
}

describe('umbel spawn --provider opencode', () => {
  test('a model opencode does not list exits 2 naming the model, with no session', async () => {
    const { worker, spawned } = await spawnOpencode({ flags: ['--model', 'nobody/nothing'] });

    expect(spawned.code).toBe(2);
    expect(spawned.stderr).toContain('nobody/nothing');
    expect(await hasSession(worker.name, at.env)).toBe(false);
    const ls = await umbel(['ls', '--all'], worker.env);
    expect(ls.code).toBe(0);
    expect(ls.stdout).not.toContain(worker.name);
    expect(await readFile(configPath(), 'utf8')).toBe(CONFIG);
    // The plugin is there first, and stays: another worker may be using it.
    expect(await readFile(pluginPath(), 'utf8')).toBe(plugin);
  });

  test('a model opencode lists spawns the worker', async () => {
    const { worker, spawned } = await spawnOpencode({ flags: ['--model', 'opencode/big-pickle'] });

    expect(spawned).toMatchObject({ code: 0, stderr: '' });
    expect((await umbel(['ls'], worker.env)).stdout).toContain(worker.name);
    expect(await readFile(configPath(), 'utf8')).toBe(CONFIG);
    expect(await readFile(pluginPath(), 'utf8')).toBe(plugin);
  });
  // opencode installs a new plugin's dependencies the first time it runs. Its
  // full-screen app takes a minute over that, on a blank screen, and drops what
  // is typed meanwhile; `opencode models` takes seconds.
  test('a plugin that is new is settled by a short command before the worker starts', async () => {
    const calls = join(at.root, 'calls');
    for (const name of ['first', 'second']) {
      const { spawned } = await spawnOpencode({
        name,
        fake: { FAKE_OPENCODE_MODELS_CALLS: calls },
      });
      expect(spawned).toMatchObject({ code: 0, stderr: '' });
      expect(await linesOf(calls)).toEqual(['called']);
    }
  });

  // `opencode models` keeps a lock on its config folder when it ends, and the next
  // start waits a minute for it, unless the plugin's dependencies went in first.
  test('the model is checked once, with the plugin already there', async () => {
    const calls = join(at.root, 'calls');
    const { spawned } = await spawnOpencode({
      flags: ['--model', 'opencode/big-pickle'],
      fake: { FAKE_OPENCODE_MODELS_CALLS: calls },
    });
    expect(spawned).toMatchObject({ code: 0, stderr: '' });
    expect(await linesOf(calls)).toEqual(['called']);
  });

  test('a plugin that cannot be settled does not stop the spawn', async () => {
    const { worker, spawned } = await spawnOpencode({ fake: { FAKE_OPENCODE_MODELS_EXIT: '1' } });
    expect(spawned.code).toBe(0);
    expect(await hasSession(worker.name, at.env)).toBe(true);
  });
});
