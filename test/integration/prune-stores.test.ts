import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runDir, writeRun } from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import type { WorkflowRun } from '../../src/core/workflow.ts';
import { type PruneOpts, prune } from '../../src/operations/cleanup/prune.ts';
import { bareSession, recordedSession } from '../support/session.ts';

// What grows beside the sessions: workflow runs, and the codex home every codex
// worker shares.

const DAY_MS = 86_400_000;
const FAKE_CODEX = join(import.meta.dir, '../fixtures/fake-codex.sh');
const OLD = '019ed9d3-8f60-7ce0-a31a-a1e9a18d6b89';
const FRESH = '019ee11e-b677-71a2-9f09-84dc1b203c16';
const HELD = '01a23783-6776-7e52-b169-f076fa7f6c63';

let state = '';
let env: Record<string, string> = {};

beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), 'umbel-prune-stores-'));
  env = { UMBEL_STATE: state };
});

afterEach(async () => {
  await rm(state, { recursive: true, force: true });
});

const age = async (path: string, days: number): Promise<void> => {
  const then = (Date.now() - days * DAY_MS) / 1000;
  await utimes(path, then, then);
};

// umbel's own machine held 904 records, and one tmux call for each took minutes.
test('a sweep of many dead sessions asks tmux about all of them at once', async () => {
  const names = Array.from({ length: 300 }, (_, i) => `dead-${i}`);
  await Promise.all(names.map((name) => recordedSession(name, env)));
  let calls = 0;
  const counted: typeof tmux.paneState = (...args) => {
    calls += 1;
    return tmux.paneState(...args);
  };
  const deps = { tmux: { ...tmux, paneState: counted } };
  expect((await prune({ env, dryRun: true, deps })).removed).toHaveLength(300);
  expect(calls).toBe(0);
});

describe('prune: workflow runs', () => {
  const run = async (runId: string, status: WorkflowRun['status'], pid: number): Promise<void> =>
    await writeRun({ runId, status, pid }, env);

  // A pid no process has: the one of a child that has ended.
  async function endedPid(): Promise<number> {
    const child = Bun.spawn(['true']);
    await child.exited;
    return child.pid;
  }

  test('takes the runs that are over, a killed one included, and leaves one that goes on', async () => {
    await run('wf-done', 'completed', process.pid);
    await run('wf-failed', 'failed', process.pid);
    await run('wf-killed', 'running', await endedPid());
    await run('wf-going', 'running', process.pid);

    const listed = await prune({ env, dryRun: true });
    expect(listed.runs).toEqual(['wf-done', 'wf-failed', 'wf-killed']);
    expect(existsSync(runDir('wf-done', env))).toBe(true);

    expect((await prune({ env })).runs).toEqual(listed.runs);
    expect(existsSync(runDir('wf-done', env))).toBe(false);
    expect(existsSync(runDir('wf-killed', env))).toBe(false);
    expect(existsSync(runDir('wf-going', env))).toBe(true);
  });

  test('keeps one that ended inside the grace period', async () => {
    await run('wf-old', 'completed', process.pid);
    await run('wf-new', 'completed', process.pid);
    await age(join(runDir('wf-old', env), 'status.json'), 2);
    expect((await prune({ env, olderThanMs: DAY_MS })).runs).toEqual(['wf-old']);
    expect(existsSync(runDir('wf-new', env))).toBe(true);
  });

  test('a selector picks sessions, so it takes no run', async () => {
    await run('wf-done', 'completed', process.pid);
    expect((await prune({ env, prefix: 'wf' })).runs).toEqual([]);
    expect(existsSync(runDir('wf-done', env))).toBe(true);
  });
});

describe('prune --transcripts', () => {
  const rollout = (id: string): string =>
    join(state, 'codex-home/sessions/2026/06/18', `rollout-2026-06-18T10-23-01-${id}.jsonl`);

  async function transcript(id: string, days: number): Promise<string> {
    await mkdir(dirname(rollout(id)), { recursive: true });
    await writeFile(rollout(id), 'x'.repeat(100));
    await age(rollout(id), days);
    return rollout(id);
  }

  const sweep = (extra: Partial<PruneOpts> = {}): ReturnType<typeof prune> =>
    prune({ env, bin: FAKE_CODEX, transcripts: true, olderThanMs: 30 * DAY_MS, ...extra });

  test('has codex delete what nothing wrote to since, and keeps the rest', async () => {
    const [old, fresh] = [await transcript(OLD, 40), await transcript(FRESH, 20)];
    const expected = [{ provider: 'codex', id: OLD, bytes: 100 }];

    expect((await sweep({ dryRun: true })).transcripts).toEqual(expected);
    expect(existsSync(old)).toBe(true);

    expect((await sweep()).transcripts).toEqual(expected);
    // codex did it, so its own databases know.
    expect(existsSync(join(state, 'codex-home', `deleted-${OLD}`))).toBe(true);
    expect(existsSync(fresh)).toBe(true);
  });

  // On a real machine the 32nd of 240 failed, and the other 208 stayed.
  test('one that codex will not delete is reported, and the rest still go', async () => {
    const [stuck, old] = [await transcript(OLD, 40), await transcript(FRESH, 40)];
    await writeFile(join(state, 'codex-home', `refuse-${OLD}`), '');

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
    await writeFile(join(state, 'codex-home', `refuse-${OLD}`), '');
    const cli = Bun.spawn(
      [
        'bun',
        join(import.meta.dir, '../../src/main.ts'),
        'prune',
        '--transcripts',
        '--older-than',
        '30d',
      ],
      { env: { ...process.env, UMBEL_STATE: state, UMBEL_CLAUDE_BIN: FAKE_CODEX }, stdout: 'pipe' },
    );
    const said = await new Response(cli.stdout).text();
    expect(await cli.exited).toBe(1);
    expect(said).toContain(`could not delete codex transcript ${OLD}`);
    expect(said).toContain('1 not deleted');
  });

  test('one that is gone although codex reported a failure counts as deleted', async () => {
    const old = await transcript(OLD, 40);
    await writeFile(join(state, 'codex-home', `fail-after-${OLD}`), '');

    const swept = await sweep();
    expect(swept.transcripts).toEqual([{ provider: 'codex', id: OLD, bytes: 100 }]);
    expect(swept.refused).toEqual([]);
    expect(existsSync(old)).toBe(false);
  });

  test('keeps an old one that a session umbel still has a record of leads to', async () => {
    const held = await transcript(HELD, 40);
    const { name } = await bareSession('holds-a-transcript', env);
    try {
      await writeFile(join(state, 'sessions', name, 'events/transcript-path'), `${held}\n`);
      expect((await sweep()).transcripts).toEqual([]);
      expect(existsSync(held)).toBe(true);
    } finally {
      await tmux.killSession(name, env);
    }
  });

  test('a plain prune deletes none', async () => {
    const old = await transcript(OLD, 400);
    expect((await prune({ env, bin: FAKE_CODEX, olderThanMs: DAY_MS })).transcripts).toEqual([]);
    expect(existsSync(old)).toBe(true);
  });

  test.each([
    ['no age', { olderThanMs: undefined }],
    ['a selector', { prefix: 'a' }],
    ['a name', { names: ['a'] }],
  ])('is refused with %s, before anything is taken', async (_, extra) => {
    const old = await transcript(OLD, 40);
    await writeRun({ runId: 'wf-done', status: 'completed', pid: process.pid }, env);
    await expect(sweep(extra)).rejects.toThrow(/--older-than/);
    expect(existsSync(old)).toBe(true);
    expect(existsSync(runDir('wf-done', env))).toBe(true);
  });
});
