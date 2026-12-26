import { describe, expect, test } from 'bun:test';
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { linesOf, spawnWorker, trySpawnWorker } from '../support/fakes.ts';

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
