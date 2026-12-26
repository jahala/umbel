/**
 * `kill` takes many names and two selectors (jahala/umbel#94).
 *
 * Cleanup used to be a hand-written loop over `umbel ls`:
 *
 *   for s in $(umbel ls | awk '/^pl-/{print $1}'); do umbel kill "$s"; done
 *
 * That loop kills every `pl-` session on the machine, including another
 * conductor's live run, and it parses a table by column so a header change
 * breaks it. So `kill` takes one or more names, or selects live sessions with
 * `--prefix` and `--repo` (a session must match both), reports each session as
 * killed, already dead or not found, and takes `--dry-run` to show the targets.
 * There is deliberately no `--all`.
 *
 * `ls --json` is the loop-free form for anyone who still needs to select: the
 * same array `status --json` prints, honouring `--all` and `--repo`.
 *
 * Driven through the CLI face, because the flags and the per-session report are
 * the contract the conductors read.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { listSessionNames } from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { TmuxError } from '../../src/core/errors.ts';
import { killMany } from '../../src/operations/cleanup/kill.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { gitRepo } from '../support/git.ts';
import { bareSession } from '../support/session.ts';
import { listSessions } from '../support/tmux.ts';

const at = bench();

const workers = async (names: string[], repo: string | null = null): Promise<void> => {
  for (const name of names) await bareSession(name, at.env, ['bash'], { repo });
};
const cli = (...args: string[]) => umbelHere(args, at.env);
const running = async (): Promise<string[]> => (await listSessions()).sort();

describe('kill — many names', () => {
  test('one call kills three and reports each', async () => {
    await workers(['a', 'b', 'c']);
    const { code, stdout } = await cli('kill', 'a', 'b', 'c');
    expect(code).toBe(0);
    for (const name of ['a', 'b', 'c']) expect(stdout).toContain(`killed ${name}`);
    expect(await running()).toEqual([]);
  });

  test('an unknown name is reported without stopping the others, and exits non-zero', async () => {
    await workers(['a', 'b']);
    const { code, stdout } = await cli('kill', 'a', 'ghost', 'b');
    expect(code).not.toBe(0);
    for (const line of ['killed a', 'not found ghost', 'killed b']) expect(stdout).toContain(line);
    expect(await running()).toEqual([]);
  });

  test('one that cannot be ended is reported, and the rest of the fleet still goes', async () => {
    const names = ['a', 'stuck', 'c'];
    await workers(names);
    const killAllButOne: typeof tmux.killSession = async (name, env) => {
      if (name === 'stuck') throw new TmuxError('kill-session', 'tmux did not answer within 5s');
      await tmux.killSession(name, env);
    };

    const results = await killMany({
      names,
      env: at.env,
      deps: { tmux: { ...tmux, killSession: killAllButOne } },
    });

    expect(results).toEqual([
      { name: 'a', outcome: 'killed' },
      { name: 'stuck', outcome: 'failed', error: expect.stringContaining('did not answer') },
      { name: 'c', outcome: 'killed' },
    ]);
    expect(await running()).toEqual(['stuck']);
  });

  test('a session that is already gone is reported as already dead', async () => {
    await workers(['gone']);
    expect((await cli('kill', 'gone')).code).toBe(0);
    const again = await cli('kill', 'gone');
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('already dead gone');
  });
});

describe('kill — --prefix', () => {
  test('--dry-run lists the matches; the real run kills them and leaves the rest', async () => {
    const matches = ['pl-1', 'pl-2', 'pl-3'];
    await workers([...matches, 'probe']);

    const dry = await cli('kill', '--prefix', 'pl-', '--dry-run');
    expect(dry.code).toBe(0);
    for (const name of matches) expect(dry.stdout).toContain(`would kill ${name}`);
    expect(dry.stdout).not.toContain('probe');
    expect(await running()).toEqual([...matches, 'probe']);

    const real = await cli('kill', '--prefix', 'pl-');
    expect(real.code).toBe(0);
    for (const name of matches) expect(real.stdout).toContain(`killed ${name}`);
    expect(await running()).toEqual(['probe']);

    // The table agrees: only the probe is left.
    const listed = await cli('ls');
    expect(listed.stdout).toContain('probe');
    for (const name of matches) expect(listed.stdout).not.toContain(name);
  });

  test('a selector that matches nothing kills nothing and says so', async () => {
    await workers(['probe']);
    const { code, stdout } = await cli('kill', '--prefix', 'pl-');
    expect(code).toBe(0);
    expect(stdout).toContain('no live sessions matched');
    expect(await running()).toEqual(['probe']);
  });

  test('--purge applies to every selected session', async () => {
    await workers(['pl-1', 'pl-2']);
    expect((await cli('kill', '--prefix', 'pl-', '--purge')).code).toBe(0);
    expect(await running()).toEqual([]);
    expect(await listSessionNames(at.env)).toEqual([]);
  });
});

describe('kill — --prefix with --repo', () => {
  test("kills only that repository's matches", async () => {
    const mine = await gitRepo(join(at.root, 'mine'));
    const theirs = await gitRepo(join(at.root, 'theirs'));
    await workers(['pl-1', 'pl-2'], mine);
    await workers(['pl-3', 'pl-4'], theirs);

    const { code, stdout } = await cli('kill', '--prefix', 'pl-', '--repo', mine);

    expect(code).toBe(0);
    for (const name of ['pl-1', 'pl-2']) expect(stdout).toContain(`killed ${name}`);
    for (const name of ['pl-3', 'pl-4']) expect(stdout).not.toContain(name);
    expect(await running()).toEqual(['pl-3', 'pl-4']);
  });
});

describe('kill — usage', () => {
  test.each([
    ['names and selectors cannot be mixed', ['probe', '--prefix', 'pl-']],
    ['no names and no selector is a usage error', []],
  ])('%s', async (_what, args) => {
    const { code, stderr } = await cli('kill', ...args);
    expect(code).toBe(2);
    expect(stderr).toContain('kill:');
  });
});

describe('ls --json', () => {
  test('agrees with the table, and --all adds the dead', async () => {
    const listed = async (...flags: string[]): Promise<string[]> => {
      const { code, stdout } = await cli('ls', '--json', ...flags);
      expect(code).toBe(0);
      return (JSON.parse(stdout) as Array<{ name: string }>).map((entry) => entry.name).sort();
    };
    await workers(['first', 'second']);

    const table = await cli('ls');
    expect(table.code).toBe(0);
    const [, ...rows] = table.stdout.trim().split('\n');
    expect(rows.map((row) => row.split(/\s{2,}/)[0]).sort()).toEqual(['first', 'second']);
    expect(await listed()).toEqual(['first', 'second']);

    expect((await cli('kill', 'first')).code).toBe(0);
    expect(await listed()).toEqual(['second']);
    expect(await listed('--all')).toEqual(['first', 'second']);
  });
});
