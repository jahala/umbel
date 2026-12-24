/**
 * umbel's opencode plugin has one home, opencode's own plugin directory
 * (umbel#124), and the user's opencode.jsonc is never read or written, whatever
 * is in it (umbel#53). Drives the real spawn against fake-opencode.sh, with
 * XDG_CONFIG_HOME and UMBEL_STATE under a tmp dir.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';
import { PLUGIN_SOURCE } from '../../src/core/providers/opencode-plugin.ts';
import { spawn } from '../../src/operations/spawn.ts';

const RUN_ID = randomBytes(4).toString('hex');
const FAKE_OPENCODE = join(import.meta.dir, '../fixtures/fake-opencode.sh');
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

let tmpDir = '';
const CREATED: { name: string; state: string }[] = [];

async function setup(text: string | null): Promise<{
  xdg: string;
  stateA: string;
  stateB: string;
  cfgPath: string;
  pluginPath: string;
  cwd: string;
}> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-oc-single-'));
  const xdg = join(tmpDir, 'xdg');
  const cfgPath = join(xdg, 'opencode', 'opencode.jsonc');
  if (text !== null) {
    await mkdir(join(xdg, 'opencode'), { recursive: true });
    await writeFile(cfgPath, text, 'utf8');
  }
  const cwd = join(tmpDir, 'cwd');
  await mkdir(cwd, { recursive: true });
  return {
    xdg,
    stateA: join(tmpDir, 'state-a'),
    stateB: join(tmpDir, 'state-b'),
    cfgPath,
    pluginPath: join(xdg, 'opencode', 'plugin', PLUGIN_FILE),
    cwd,
  };
}

function sessionName(suffix: string): string {
  return `i${RUN_ID}${suffix}`;
}

async function spawnOpencode(
  env: Record<string, string | undefined>,
  cwd: string,
  name: string,
): Promise<void> {
  CREATED.push({ name, state: env.UMBEL_STATE ?? '' });
  await spawn({ provider: 'opencode', bin: FAKE_OPENCODE, cwd, env, name });
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function backdate(path: string): Promise<number> {
  const past = new Date(Date.now() - 60_000);
  await utimes(path, past, past);
  return (await stat(path)).mtimeMs;
}

afterEach(async () => {
  await Promise.all(
    CREATED.splice(0).map(({ name, state }) =>
      killSession(name, { UMBEL_STATE: state }).catch(() => undefined),
    ),
  );
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
  }
});

describe('the umbel opencode plugin', () => {
  test.each([
    ['commented', COMMENTED],
    ['unparsable', BROKEN],
  ])('two state roots share one plugin file and leave a %s config alone', async (_, config) => {
    const { xdg, stateA, stateB, cfgPath, pluginPath, cwd } = await setup(config);
    const mtimeBefore = await backdate(cfgPath);

    await spawnOpencode({ UMBEL_STATE: stateA, XDG_CONFIG_HOME: xdg }, cwd, sessionName('a'));
    await spawnOpencode({ UMBEL_STATE: stateB, XDG_CONFIG_HOME: xdg }, cwd, sessionName('b'));

    expect(await readFile(cfgPath, 'utf8')).toBe(config);
    expect((await stat(cfgPath)).mtimeMs).toBe(mtimeBefore);
    expect(await readdir(join(xdg, 'opencode', 'plugin'))).toEqual([PLUGIN_FILE]);
    expect(await readFile(pluginPath, 'utf8')).toBe(PLUGIN_SOURCE);
  });

  test('another version of the plugin is replaced', async () => {
    const { xdg, stateA, pluginPath, cwd } = await setup(null);
    await mkdir(join(xdg, 'opencode', 'plugin'), { recursive: true });
    await writeFile(pluginPath, '// an older umbel, without the session guard\n', 'utf8');

    await spawnOpencode({ UMBEL_STATE: stateA, XDG_CONFIG_HOME: xdg }, cwd, sessionName('d'));

    expect(await readFile(pluginPath, 'utf8')).toBe(PLUGIN_SOURCE);
  });

  test('with no config, spawn writes the plugin and creates no opencode.jsonc', async () => {
    const { xdg, stateA, cfgPath, pluginPath, cwd } = await setup(null);

    await spawnOpencode({ UMBEL_STATE: stateA, XDG_CONFIG_HOME: xdg }, cwd, sessionName('e'));

    expect(await readFile(pluginPath, 'utf8')).toBe(PLUGIN_SOURCE);
    expect(await exists(cfgPath)).toBe(false);
  });
});
