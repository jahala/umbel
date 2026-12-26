/**
 * umbel's opencode plugin has one home, opencode's own plugin directory
 * (umbel#124), and the user's opencode.jsonc is never read or written, whatever
 * is in it (umbel#53). Drives the real spawn against fake-opencode.sh, with
 * XDG_CONFIG_HOME and UMBEL_STATE under a tmp dir.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import plugin from '../../src/core/providers/opencode-plugin.js' with { type: 'text' };
import { bench } from '../support/bench.ts';
import { spawnFake } from '../support/fakes.ts';

const PLUGIN_FILE = 'opencode-stop.ts';
const USER_PLUGIN = '/home/user/.config/opencode/my-plugin.ts';
const COMMENTED = `/* hand-edited */
{
  "plugin": ["${USER_PLUGIN}",],
  "model": "ollama/some-model", // pinned
}
`;
// A missing comma between members: not JSONC at all.
const BROKEN = `{ "model": "ollama/some-model" "provider": {} }`;

const at = bench();
let xdg = '';
let config = '';
let plugins = '';

beforeEach(async () => {
  xdg = join(at.root, 'xdg');
  config = join(xdg, 'opencode', 'opencode.jsonc');
  plugins = join(xdg, 'opencode', 'plugin');
  await mkdir(plugins, { recursive: true });
});

const spawnOpencode = (name: string, state = at.state) =>
  spawnFake(at, {
    provider: 'opencode',
    name,
    env: { UMBEL_STATE: state, XDG_CONFIG_HOME: xdg },
  });
const installed = (): Promise<string> => readFile(join(plugins, PLUGIN_FILE), 'utf8');

describe('the umbel opencode plugin', () => {
  test.each([
    ['commented', COMMENTED],
    ['unparsable', BROKEN],
  ])('two state roots share one plugin file and leave a %s config alone', async (_, text) => {
    await writeFile(config, text);
    const past = new Date(Date.now() - 60_000);
    await utimes(config, past, past);
    const { mtimeMs } = await stat(config);

    await spawnOpencode('a');
    await spawnOpencode('b', join(at.root, 'state-b'));

    expect(await readFile(config, 'utf8')).toBe(text);
    expect((await stat(config)).mtimeMs).toBe(mtimeMs);
    expect(await readdir(plugins)).toEqual([PLUGIN_FILE]);
    expect(await installed()).toBe(plugin);
  });

  test('another version of the plugin is replaced', async () => {
    const older = '// an older umbel, without the session guard\n';
    await writeFile(join(plugins, PLUGIN_FILE), older);
    await spawnOpencode('d');
    expect(await installed()).toBe(plugin);
  });

  test('with no config, spawn writes the plugin and creates no opencode.jsonc', async () => {
    await spawnOpencode('e');
    expect(await installed()).toBe(plugin);
    expect(existsSync(config)).toBe(false);
  });
});
