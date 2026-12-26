import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paneState } from '../../src/adapters/tmux.ts';
import plugin from '../../src/core/providers/opencode-plugin.js' with { type: 'text' };
import { bench } from '../support/bench.ts';
import { startUmbel, turn, umbel } from '../support/cli.ts';
import {
  type FakeSpawn,
  FIXTURES,
  linesOf,
  spawnWorker,
  trySpawnWorker,
} from '../support/fakes.ts';
import { hasSession } from '../support/tmux.ts';
import { until } from '../support/until.ts';

// A codex worker spawns in a directory codex has never seen (jahala/umbel#112).
// Every pleach worktree is one. codex 0.154.0 opens there on its update dialog
// and then its trust dialog, whose second option quits with status 0. The skipped
// update dialog stays in tmux scrollback, so a startup loop that matched dialogs
// against scrollback answered the trust dialog with the update dialog's Down and
// quit codex. The cwd is a link, so the trust override has to name the real path to
// be honoured.

const at = bench();
const DOWN = '\u001b[B';

async function spawnFresh(fake: Record<string, string> = {}) {
  const cwd = join(at.root, 'link');
  await symlink(at.cwd, cwd);
  const stdinLog = join(at.root, 'stdin.log');
  const worker = await spawnWorker(at, {
    provider: 'codex',
    cwd,
    flags: ['--unattended'],
    fake: { FAKE_CODEX_STDIN_LOG: stdinLog, FAKE_CODEX_STARTUP: '0154-fresh', ...fake },
  });
  return { ...worker, typed: await linesOf(stdinLog) };
}

describe('umbel spawn --provider codex in a directory codex has never seen', () => {
  test('trusts the directory at launch, skips the update, and types nothing at the ready screen', async () => {
    const w = await spawnFresh();

    expect(w.typed).toEqual([DOWN]);

    const waited = await turn(w.name, 'go', w.env);
    expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });
  });

  test('answers the trust dialog with Enter when codex ignores the override, the update dialog still in scrollback', async () => {
    const w = await spawnFresh({ FAKE_CODEX_REFUSE_TRUST: '1' });

    expect(w.typed).toEqual([DOWN, '']);
  });
});

describe('umbel spawn with a --cwd that does not exist', () => {
  test('exits 2 naming the directory, where it used to start the worker somewhere else', async () => {
    const missing = join(at.root, 'gone');
    const { worker, spawned } = await trySpawnWorker(at, { provider: 'codex', cwd: missing });

    expect(spawned.code).toBe(2);
    expect(spawned.stderr).toContain(missing);
    expect(JSON.parse((await umbel(['ls', '--json', '--all'], worker.env)).stdout)).toEqual([]);
  });
});

// Every codex worker shares one CODEX_HOME, and codex 0.154.0 brings its
// database there up to date as it starts. Of two that start together on a new
// home, or after an update, one finds the other halfway and exits with status 1.
// The text is what the real one printed on 25 December 2026.

const RACE = join(FIXTURES, 'startup/codex-0.154.0-migration-race.txt');

async function spawnFailing(times: number, errorText: string) {
  const errorFile = join(at.root, 'error.txt');
  await writeFile(errorFile, errorText);
  const { worker, spawned } = await trySpawnWorker(at, {
    provider: 'codex',
    flags: ['--unattended'],
    fake: {
      FAKE_CODEX_START_ERROR: errorFile,
      FAKE_CODEX_START_FAILS: String(times),
      FAKE_CODEX_STARTUP: '0154',
    },
  });
  const starts = (await linesOf(join(at.state, 'codex-home/starts'))).length;
  return { ...worker, spawned, starts };
}

describe('umbel spawn when codex loses the race for its own database', () => {
  test('starts it again, and the worker answers', async () => {
    const w = await spawnFailing(1, await readFile(RACE, 'utf8'));

    expect(w.spawned.stderr).toBe('');
    expect(w.spawned.code).toBe(0);
    expect(w.starts).toBe(2);

    expect((await turn(w.name, 'hello', w.env)).code).toBe(0);
    expect((await umbel(['read', w.name], w.env)).stdout).toContain('Response to: hello');
  });

  test('gives up when it never starts, says what codex printed, and leaves nothing', async () => {
    const w = await spawnFailing(100, await readFile(RACE, 'utf8'));

    expect(w.spawned.code).not.toBe(0);
    expect(w.spawned.stderr).toContain('duplicate column name: thread_id');
    expect(w.starts).toBe(5);
    expect((await umbel(['status', '--json'], w.env)).stdout).not.toContain(w.name);
  });

  test('does not start it again for any other failure', async () => {
    const w = await spawnFailing(1, "error: unexpected argument '--nope' found\n");

    expect(w.spawned.code).not.toBe(0);
    expect(w.spawned.stderr).toContain("unexpected argument '--nope'");
    expect(w.starts).toBe(1);
  });
});

/**
 * `umbel spawn --provider opencode` through the CLI, against fake-opencode.sh
 * (its `models` verb lists opencode/big-pickle and ollama/some-model): the
 * user's config survives (umbel#53), and so does their choice of model.
 */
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

describe('a spawn that was cut short', () => {
  // umbel#205: spawn starts the worker, then watches it for up to 30 s. One that was
  // killed in between left a worker running that no list showed, and only someone
  // who still knew its name could end it. SIGKILL stands for every way to go, since
  // no program can catch it.

  const name = 'cut';

  beforeEach(async () => {
    // A CLI that never shows its ready screen, so spawn is still watching.
    const bin = join(at.root, 'never-ready.sh');
    await writeFile(bin, '#!/bin/sh\nwhile read -r _; do :; done\n', { mode: 0o755 });

    const spawn = startUmbel(['spawn', '--name', name, '--cwd', at.cwd], {
      ...at.env,
      UMBEL_CLAUDE_BIN: bin,
    });
    await until('the worker is there', async () => {
      expect(spawn.exitCode).toBeNull();
      return (await paneState(name, at.env)).exists;
    });
    spawn.kill('SIGKILL');
    await spawn.exited;
  });

  test('the worker of an interrupted spawn is listed, as one that is still starting', async () => {
    const listed = JSON.parse((await umbel(['ls', '--json'], at.env)).stdout);
    expect(listed).toMatchObject([{ name, alive: true, state: 'starting', cwd: at.cwd }]);

    const named = await umbel(['status', name], at.env);
    expect(named.code).toBe(0);
    expect(named.stdout).toContain('starting');
  });

  test('it takes no prompt, since nobody saw its CLI come up', async () => {
    const sent = await umbel(['send', name, 'hello'], at.env);
    expect(sent.code).toBe(2);
    expect(sent.stderr).toContain('not finished starting');
  });

  test('kill finds it by selector, and leaves no claim on the name', async () => {
    const killed = await umbel(['kill', '--prefix', name], at.env);
    expect(killed.stdout).toContain(`killed ${name}`);
    expect((await paneState(name, at.env)).exists).toBe(false);
    expect(await readdir(join(at.state, 'spawning'))).toEqual([]);
  });
});
