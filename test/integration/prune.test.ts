/**
 * `prune` sweeps tombstones (jahala/umbel#73).
 *
 * `kill` keeps the session directory and `remain-on-exit` keeps the pane, so a
 * post-mortem always has something to read — and a machine that spawns workers
 * all day accumulates both. `prune` is the sweep: it removes the directories
 * and the tmux remains of sessions that are dead, and only those. A worker
 * still running is untouched, because the whole point of keeping the record is
 * lost if the sweep can take a live fleet with it.
 *
 * `--older-than` is the grace period: a tombstone younger than it stays, so a
 * conductor can sweep on a timer without racing its own post-mortem.
 *
 * Driven through the CLI face, because the flag and what the sweep reports are
 * part of the contract; the filesystem and tmux are read directly, because they
 * are what the claim is about.
 */
import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { takeClaim } from '../../src/adapters/state/claims.ts';
import { listSessionNames, writeDead } from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { prune } from '../../src/operations/cleanup/prune.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { gitRepo } from '../support/git.ts';
import { bareSession, recordedSession } from '../support/session.ts';
import { hasSession, listSessions } from '../support/tmux.ts';
import { until } from '../support/until.ts';

const HOUR_MS = 60 * 60 * 1000;

const at = bench();
const cli = (...args: string[]) => umbelHere(args, at.env);

const kept = async (): Promise<string[]> => (await listSessionNames(at.env)).sort();

// A worker that ended by itself: its pane is still there, and so is the account of
// its death.
async function corpse(name: string, agedMs = 0): Promise<void> {
  await bareSession(name, at.env, ['true']);
  await until('the worker ends', async () => (await tmux.paneState(name)).dead);
  await writeDead(name, { at: Date.now() - agedMs, exitCode: 0 }, at.env);
}

describe('prune — dead sessions go, live ones stay', () => {
  test('removes a dead worker directory and its tmux remains, and reports it', async () => {
    await corpse('dead');
    await bareSession('live', at.env);

    const swept = await cli('prune');
    expect(swept.code).toBe(0);
    // A sweep that says nothing leaves the caller guessing what it took.
    expect(swept.stdout).toContain('dead');

    expect(await kept()).toEqual(['live']);
    expect(await listSessions()).toEqual(['live']);
    expect((await tmux.paneState('live')).dead).toBe(false);
  });

  // Torn down behind umbel's back: another agent's cleanup, a reboot. There is no
  // `events/dead` to date it by, only the directory the spawn wrote.
  test('sweeps a session whose tmux session is gone entirely', async () => {
    await recordedSession('gone', at.env);
    expect((await cli('prune')).code).toBe(0);
    expect(await kept()).toEqual([]);
  });

  test('--older-than keeps a fresh tombstone and takes an aged one', async () => {
    await corpse('fresh');
    await corpse('aged', 2 * HOUR_MS);

    expect((await cli('prune', '--older-than', '1h')).code).toBe(0);

    // Inside the grace period the record is still what a post-mortem reads, so
    // neither the directory nor the pane may be taken.
    expect(await kept()).toEqual(['fresh']);
    expect(await listSessions()).toEqual(['fresh']);
  });
});

describe('prune — a worker that is being started', () => {
  // Its record is written before the worker is, so for a moment it looks dead.
  test('is left alone while its spawn runs, and swept once it is not', async () => {
    await recordedSession('starting', at.env);
    const claim = await takeClaim('spawning', 'starting', at.env);

    expect((await prune({ env: at.env })).removed).toEqual([]);
    expect(await kept()).toEqual(['starting']);

    await claim?.release();
    expect((await prune({ env: at.env })).removed).toEqual(['starting']);
  });
});

// The selectors (umbel#170). An overnight build leaves a few hundred dead sessions.
// The conductor needs to remove that run's and leave older dead sessions of other
// projects alone, so a sweep takes the same names, prefix and repo a kill takes, and
// an `--older-than` can still narrow it.
describe('prune — --prefix', () => {
  test('sweeps only the dead sessions whose name matches', async () => {
    for (const name of ['pd-1', 'pd-2', 'other']) await recordedSession(name, at.env);

    const swept = await cli('prune', '--prefix', 'pd-');

    expect(swept.code).toBe(0);
    for (const name of ['pd-1', 'pd-2']) expect(swept.stdout).toContain(`removed ${name}`);
    expect(swept.stdout).not.toContain('other');
    expect(await kept()).toEqual(['other']);
  });
});

describe('prune — --repo', () => {
  test("sweeps only that repository's dead sessions", async () => {
    for (const name of ['mine', 'theirs']) {
      await recordedSession(name, at.env, { repo: await gitRepo(join(at.root, name)) });
    }

    const swept = await cli('prune', '--repo', join(at.root, 'mine'));

    expect(swept.code).toBe(0);
    expect(swept.stdout).toContain('removed mine');
    expect(swept.stdout).not.toContain('theirs');
    expect(await kept()).toEqual(['theirs']);
  });
});

describe('prune — a live match', () => {
  test('is reported and left alone', async () => {
    await recordedSession('pd-dead', at.env);
    await bareSession('pd-live', at.env);
    const before = await tmux.paneState('pd-live');

    const swept = await cli('prune', '--prefix', 'pd-');

    expect(swept.code).toBe(0);
    expect(swept.stdout).toContain('removed pd-dead');
    expect(swept.stdout).toContain('kept pd-live (live)');
    expect(await kept()).toEqual(['pd-live']);
    // The same worker, still running.
    expect(await tmux.paneState('pd-live')).toEqual(before);
  });
});

describe('prune — --dry-run', () => {
  test('reports what it would remove and removes nothing', async () => {
    await corpse('pd-dead');

    const dry = await cli('prune', '--prefix', 'pd-', '--dry-run');
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain('would remove pd-dead');
    expect(await kept()).toEqual(['pd-dead']);
    expect(await hasSession('pd-dead')).toBe(true);

    const real = await cli('prune', '--prefix', 'pd-');
    expect(real.code).toBe(0);
    expect(real.stdout).toContain('removed pd-dead');
    expect(await kept()).toEqual([]);
  });
});

describe('prune — a selector with --older-than', () => {
  test('keeps a matched record inside the grace period and leaves other names alone', async () => {
    await corpse('pd-aged', 2 * HOUR_MS);
    await corpse('pd-fresh');
    // Old enough to go: only the prefix may keep it.
    await corpse('other', 2 * HOUR_MS);

    const swept = await cli('prune', '--prefix', 'pd-', '--older-than', '1h');

    expect(swept.code).toBe(0);
    expect(swept.stdout).toContain('removed pd-aged');
    expect(await kept()).toEqual(['other', 'pd-fresh']);
    expect(await hasSession('pd-fresh')).toBe(true);
  });
});

describe('prune — names', () => {
  test('sweeps exactly the named dead session, and reports a named live one', async () => {
    for (const name of ['dead', 'untouched']) await recordedSession(name, at.env);
    await bareSession('alive', at.env);

    const swept = await cli('prune', 'dead', 'alive');

    expect(swept.code).toBe(0);
    expect(swept.stdout).toContain('removed dead');
    expect(swept.stdout).toContain('kept alive (live)');
    expect(swept.stdout).not.toContain('untouched');
    expect(await kept()).toEqual(['alive', 'untouched']);
    expect(await hasSession('alive')).toBe(true);
  });

  test('a name umbel holds no record of is reported, and the run exits non-zero', async () => {
    const { code, stdout } = await cli('prune', 'ghost');
    expect(code).toBe(1);
    expect(stdout).toContain('not found ghost');
  });
});

describe('prune: a name that was taken again', () => {
  // The panes are listed once, before the first removal. A spawn that reuses a dead
  // worker's name after that has a live worker where the listing said dead.
  test('a worker that started after the listing is left alone', async () => {
    const name = 'again';
    await recordedSession(name, at.env);
    const thenTakeTheName: typeof tmux.paneStates = async (...args) => {
      const panes = await tmux.paneStates(...args);
      await tmux.newSession({ name, cwd: at.cwd, cmd: ['bash'] }, at.env);
      return panes;
    };

    const { removed } = await prune({
      env: at.env,
      deps: { tmux: { ...tmux, paneStates: thenTakeTheName } },
    });

    expect(removed).toEqual([]);
    expect(await hasSession(name)).toBe(true);
    expect(await kept()).toEqual([name]);
  });
});

describe('prune — usage', () => {
  test('names and selectors cannot be mixed', async () => {
    const { code, stderr } = await cli('prune', 'probe', '--prefix', 'pd-');
    expect(code).toBe(2);
    expect(stderr).toContain('prune:');
  });
});

// The reference names the flags and the field
// ---------------------------------------------------------------------------

const REFERENCE = join(import.meta.dir, '../../docs/cli-reference.md');

// Everything from the heading to the next one of the same or higher level.
function section(doc: string, heading: RegExp): string {
  const lines = doc.split('\n');
  const start = lines.findIndex((line) => heading.test(line));
  expect(start).toBeGreaterThanOrEqual(0);
  const level = (lines[start] ?? '').match(/^#+/)?.[0].length ?? 3;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => {
    const hashes = line.match(/^#+/)?.[0].length;
    return hashes !== undefined && hashes <= level;
  });
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

describe('docs/cli-reference.md', () => {
  test('names exitCode on a dead wait, kill --purge and prune --older-than', async () => {
    const doc = await readFile(REFERENCE, 'utf8');

    const wait = section(doc, /^### wait\b/);
    const deadRow = wait.split('\n').find((line) => /^\|\s*dead\s*\|/.test(line)) ?? '';
    expect(deadRow).toContain('exitCode');
    expect(section(doc, /^### kill\b/)).toContain('--purge');
    expect(section(doc, /^### prune\b/)).toContain('--older-than');
  });
});
