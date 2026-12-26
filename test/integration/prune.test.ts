import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { takeClaim } from '../../src/adapters/state/claims.ts';
import {
  eventPath,
  listSessionNames,
  runDir,
  writeDead,
  writeRun,
} from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import type { WorkflowRun } from '../../src/core/workflow.ts';
import { type PruneOpts, prune } from '../../src/operations/cleanup/prune.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { FAKE } from '../support/fakes.ts';
import { gitRepo } from '../support/git.ts';
import { endedPid } from '../support/procs.ts';
import { bareSession, recordedSession } from '../support/session.ts';
import { hasSession, listSessions } from '../support/tmux.ts';
import { until } from '../support/until.ts';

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

const DAY_MS = 86_400_000;
const OLD = '019ed9d3-8f60-7ce0-a31a-a1e9a18d6b89';
const FRESH = '019ee11e-b677-71a2-9f09-84dc1b203c16';
const HELD = '01a23783-6776-7e52-b169-f076fa7f6c63';

const age = async (path: string, days: number): Promise<void> => {
  const then = (Date.now() - days * DAY_MS) / 1000;
  await utimes(path, then, then);
};

// umbel's own machine held 904 records, and one tmux call for each took minutes.
test('a sweep of many dead sessions asks tmux about all of them at once', async () => {
  const names = Array.from({ length: 300 }, (_, i) => `dead-${i}`);
  await Promise.all(names.map((name) => recordedSession(name, at.env)));
  let calls = 0;
  const counted: typeof tmux.paneState = (...args) => {
    calls += 1;
    return tmux.paneState(...args);
  };
  const deps = { tmux: { ...tmux, paneState: counted } };
  expect((await prune({ env: at.env, dryRun: true, deps })).removed).toHaveLength(300);
  expect(calls).toBe(0);
});

describe('prune: workflow runs', () => {
  const run = async (runId: string, status: WorkflowRun['status'], pid: number): Promise<void> =>
    await writeRun({ runId, status, pid }, at.env);

  test('takes the runs that are over, a killed one included, and leaves one that goes on', async () => {
    await run('wf-done', 'completed', process.pid);
    await run('wf-failed', 'failed', process.pid);
    await run('wf-killed', 'running', await endedPid());
    await run('wf-going', 'running', process.pid);

    const listed = await prune({ env: at.env, dryRun: true });
    expect(listed.runs).toEqual(['wf-done', 'wf-failed', 'wf-killed']);
    expect(existsSync(runDir('wf-done', at.env))).toBe(true);

    expect((await prune({ env: at.env })).runs).toEqual(listed.runs);
    expect(existsSync(runDir('wf-done', at.env))).toBe(false);
    expect(existsSync(runDir('wf-killed', at.env))).toBe(false);
    expect(existsSync(runDir('wf-going', at.env))).toBe(true);
  });

  test('keeps one that ended inside the grace period', async () => {
    await run('wf-old', 'completed', process.pid);
    await run('wf-new', 'completed', process.pid);
    await age(join(runDir('wf-old', at.env), 'status.json'), 2);
    expect((await prune({ env: at.env, olderThanMs: DAY_MS })).runs).toEqual(['wf-old']);
    expect(existsSync(runDir('wf-new', at.env))).toBe(true);
  });

  test('a selector picks sessions, so it takes no run', async () => {
    await run('wf-done', 'completed', process.pid);
    expect((await prune({ env: at.env, prefix: 'wf' })).runs).toEqual([]);
    expect(existsSync(runDir('wf-done', at.env))).toBe(true);
  });
});

describe('prune --transcripts', () => {
  const rollout = (id: string): string =>
    join(at.state, 'codex-home/sessions/2026/06/18', `rollout-2026-06-18T10-23-01-${id}.jsonl`);

  async function transcript(id: string, days: number): Promise<string> {
    await mkdir(dirname(rollout(id)), { recursive: true });
    await writeFile(rollout(id), 'x'.repeat(100));
    await age(rollout(id), days);
    return rollout(id);
  }

  const sweep = (extra: Partial<PruneOpts> = {}): ReturnType<typeof prune> =>
    prune({ env: at.env, bin: FAKE.codex, transcripts: true, olderThanMs: 30 * DAY_MS, ...extra });

  test('has codex delete what nothing wrote to since, and keeps the rest', async () => {
    const [old, fresh] = [await transcript(OLD, 40), await transcript(FRESH, 20)];
    const expected = [{ provider: 'codex', id: OLD, bytes: 100 }];

    expect((await sweep({ dryRun: true })).transcripts).toEqual(expected);
    expect(existsSync(old)).toBe(true);

    expect((await sweep()).transcripts).toEqual(expected);
    // codex did it, so its own databases know.
    expect(existsSync(join(at.state, 'codex-home', `deleted-${OLD}`))).toBe(true);
    expect(existsSync(fresh)).toBe(true);
  });

  // On a real machine the 32nd of 240 failed, and the other 208 stayed.
  test('one that codex will not delete is reported, and the rest still go', async () => {
    const [stuck, old] = [await transcript(OLD, 40), await transcript(FRESH, 40)];
    await writeFile(join(at.state, 'codex-home', `refuse-${OLD}`), '');

    const swept = await sweep();
    expect(swept.transcripts).toEqual([{ provider: 'codex', id: FRESH, bytes: 100 }]);
    expect(swept.refused).toEqual([
      { provider: 'codex', id: OLD, reason: expect.stringContaining('failed to delete session') },
    ]);
    expect(existsSync(stuck)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  test('the command exits 1 and says which one stayed', async () => {
    await transcript(OLD, 40);
    await writeFile(join(at.state, 'codex-home', `refuse-${OLD}`), '');
    const { code, stdout } = await umbelHere(['prune', '--transcripts', '--older-than', '30d'], {
      ...at.env,
      UMBEL_CLAUDE_BIN: FAKE.codex,
    });
    expect(code).toBe(1);
    expect(stdout).toContain(`could not delete codex transcript ${OLD}`);
    expect(stdout).toContain('1 not deleted');
  });

  test('one that is gone although codex reported a failure counts as deleted', async () => {
    const old = await transcript(OLD, 40);
    await writeFile(join(at.state, 'codex-home', `fail-after-${OLD}`), '');

    const swept = await sweep();
    expect(swept.transcripts).toEqual([{ provider: 'codex', id: OLD, bytes: 100 }]);
    expect(swept.refused).toEqual([]);
    expect(existsSync(old)).toBe(false);
  });

  test('keeps an old one that a session umbel still has a record of leads to', async () => {
    const held = await transcript(HELD, 40);
    await bareSession('holder', at.env);
    await writeFile(eventPath('holder', 'transcript-path', at.env), `${held}\n`);
    expect((await sweep()).transcripts).toEqual([]);
    expect(existsSync(held)).toBe(true);
  });

  test('a plain prune deletes none', async () => {
    const old = await transcript(OLD, 400);
    expect(
      (await prune({ env: at.env, bin: FAKE.codex, olderThanMs: DAY_MS })).transcripts,
    ).toEqual([]);
    expect(existsSync(old)).toBe(true);
  });

  test.each([
    ['no age', { olderThanMs: undefined }],
    ['a selector', { prefix: 'a' }],
    ['a name', { names: ['a'] }],
  ])('is refused with %s, before anything is taken', async (_, extra) => {
    const old = await transcript(OLD, 40);
    await writeRun({ runId: 'wf-done', status: 'completed', pid: process.pid }, at.env);
    await expect(sweep(extra)).rejects.toThrow(/--older-than/);
    expect(existsSync(old)).toBe(true);
    expect(existsSync(runDir('wf-done', at.env))).toBe(true);
  });
});
