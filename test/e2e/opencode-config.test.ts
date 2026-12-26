/**
 * `umbel spawn --provider opencode` through the CLI, against fake-opencode.sh
 * (its `models` verb lists opencode/big-pickle and ollama/some-model): the
 * user's config survives (umbel#53), and so does their choice of model.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';
import { PLUGIN_SOURCE } from '../../src/core/providers/opencode-plugin.ts';
import { hasSession } from '../support/tmux.ts';

const RUN_ID = randomBytes(4).toString('hex');
const MAIN = join(import.meta.dir, '../../src/main.ts');
const FAKE_OPENCODE = join(import.meta.dir, '../fixtures/fake-opencode.sh');

const CONFIG = `{
  // this comment is legal JSONC and accepted by opencode
  "plugin": ["npm-plugin",],
  "provider": { "ollama": { "options": { "baseURL": "http://localhost:11434/v1" } } }
}
`;

let tmpDir = '';
const CREATED: string[] = [];

async function setup(text: string): Promise<{
  env: Record<string, string>;
  cfgPath: string;
  pluginPath: string;
  cwd: string;
}> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-oc-e2e-'));
  const xdg = join(tmpDir, 'xdg');
  const cfgPath = join(xdg, 'opencode', 'opencode.jsonc');
  await mkdir(join(xdg, 'opencode'), { recursive: true });
  await writeFile(cfgPath, text, 'utf8');
  const cwd = join(tmpDir, 'cwd');
  await mkdir(cwd, { recursive: true });
  return {
    env: { UMBEL_STATE: tmpDir, XDG_CONFIG_HOME: xdg, UMBEL_CLAUDE_BIN: FAKE_OPENCODE },
    cfgPath,
    pluginPath: join(xdg, 'opencode', 'plugin', 'opencode-stop.ts'),
    cwd,
  };
}

function sessionName(suffix: string): string {
  const name = `e${RUN_ID}${suffix}`;
  CREATED.push(name);
  return name;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], env: Record<string, string>): Promise<RunResult> {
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
  return { code: code ?? 1, stdout, stderr };
}

function spawnArgs(name: string, cwd: string, model?: string): string[] {
  const args = ['spawn', '--provider', 'opencode', '--name', name, '--cwd', cwd];
  return model === undefined ? args : [...args, '--model', model];
}

afterEach(async () => {
  await Promise.all(
    CREATED.splice(0).map((n) => killSession(n, { UMBEL_STATE: tmpDir }).catch(() => undefined)),
  );
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
  }
});

describe('umbel spawn --provider opencode', () => {
  test('a model opencode does not list exits 2 naming the model, with no session', async () => {
    const { env, cfgPath, pluginPath, cwd } = await setup(CONFIG);
    const before = await readFile(cfgPath);
    const name = sessionName('c');

    const r = await runCli(spawnArgs(name, cwd, 'nobody/nothing'), env);

    expect(r.code).toBe(2);
    expect(r.stderr).toContain('nobody/nothing');
    expect(await hasSession(name, env)).toBe(false);
    const ls = await runCli(['ls'], env);
    expect(ls.code).toBe(0);
    expect(ls.stdout).not.toContain(name);
    expect((await readFile(cfgPath)).equals(before)).toBe(true);
    // The plugin is there first, and stays: another worker may be using it.
    expect(await readFile(pluginPath, 'utf8')).toBe(PLUGIN_SOURCE);
  });

  test('a model opencode lists spawns the worker', async () => {
    const { env, cfgPath, pluginPath, cwd } = await setup(CONFIG);
    const name = sessionName('d');

    const r = await runCli(spawnArgs(name, cwd, 'opencode/big-pickle'), env);

    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(await hasSession(name, env)).toBe(true);
    const ls = await runCli(['ls'], env);
    expect(ls.stdout).toContain(name);
    expect(await readFile(cfgPath, 'utf8')).toBe(CONFIG);
    expect(await readFile(pluginPath, 'utf8')).toBe(PLUGIN_SOURCE);
  });

  // opencode installs a new plugin's dependencies the first time it runs. Its
  // full-screen app takes a minute over that, on a blank screen, and drops what
  // is typed meanwhile; `opencode models` takes seconds.
  test('a plugin that is new is settled by a short command before the worker starts', async () => {
    const { env, cwd } = await setup(CONFIG);
    const calls = join(tmpDir, 'calls');
    const record = ['--env', `FAKE_OPENCODE_MODELS_CALLS=${calls}`];

    const first = await runCli([...spawnArgs(sessionName('e'), cwd), ...record], env);
    expect(first).toMatchObject({ code: 0, stderr: '' });
    expect(await readFile(calls, 'utf8')).toBe('called\n');

    const second = await runCli([...spawnArgs(sessionName('f'), cwd), ...record], env);
    expect(second).toMatchObject({ code: 0, stderr: '' });
    expect(await readFile(calls, 'utf8')).toBe('called\n');
  });

  // `opencode models` keeps a lock on its config folder when it ends, and the next
  // start waits a minute for it, unless the plugin's dependencies went in first.
  test('the model is checked once, with the plugin already there', async () => {
    const { env, cwd } = await setup(CONFIG);
    const calls = join(tmpDir, 'calls');
    const record = ['--env', `FAKE_OPENCODE_MODELS_CALLS=${calls}`];
    const args = [...spawnArgs(sessionName('h'), cwd, 'opencode/big-pickle'), ...record];
    expect(await runCli(args, env)).toMatchObject({ code: 0, stderr: '' });
    expect(await readFile(calls, 'utf8')).toBe('called\n');
  });

  test('a plugin that cannot be settled does not stop the spawn', async () => {
    const { env, cwd } = await setup(CONFIG);
    const name = sessionName('g');
    const failing = ['--env', 'FAKE_OPENCODE_MODELS_EXIT=1'];

    expect(await runCli([...spawnArgs(name, cwd), ...failing], env)).toMatchObject({ code: 0 });
    expect(await hasSession(name, env)).toBe(true);
  });
});
