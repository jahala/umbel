import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as launchFiles from '../../src/adapters/launch-files.ts';
import { isRunning } from '../../src/adapters/procs.ts';
import { listSessionNames, readDead, sessionDir } from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { TmuxError } from '../../src/core/errors.ts';
import type { WaitReason } from '../../src/core/wait-reasons.ts';
import { kill, killMany } from '../../src/operations/cleanup/kill.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { status } from '../../src/operations/views/status.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { CLAUDE_BOX } from '../support/claude-screen.ts';
import { umbelHere } from '../support/cli.ts';
import { fakeOpts, spawnFake } from '../support/fakes.ts';
import { gitRepo } from '../support/git.ts';
import { stillRuns } from '../support/procs.ts';
import { bareSession, recordedSession } from '../support/session.ts';
import { hasSession, listSessions } from '../support/tmux.ts';
import { until } from '../support/until.ts';

const at = bench();
const name = 'worker';

describe('kill — existing session', () => {
  test('removes the tmux session and keeps the state dir', async () => {
    await spawnFake(at, { name });
    await kill({ name, env: at.env });
    expect(await hasSession(name)).toBe(false);
    expect(existsSync(sessionDir(name, at.env))).toBe(true);
  });

  test('purge removes the state dir too', async () => {
    await spawnFake(at, { name });
    await kill({ name, purge: true, env: at.env });
    expect(await hasSession(name)).toBe(false);
    expect(existsSync(sessionDir(name, at.env))).toBe(false);
  });
});

describe('kill — idempotent', () => {
  test('does not throw when session does not exist in tmux', async () => {
    await recordedSession(name, at.env);
    await kill({ name, env: at.env });
  });

  test('does not throw when neither tmux session nor state exists', async () => {
    await kill({ name, env: at.env });
  });

  test('kill after manual tmux kill does not throw', async () => {
    await spawnFake(at, { name });
    await tmux.killSession(name);
    await kill({ name, env: at.env });
  });

  test('double kill does not throw', async () => {
    await spawnFake(at, { name });
    await kill({ name, env: at.env });
    await kill({ name, env: at.env });
  });
});

describe('kill — plain tmux session', () => {
  test('kills tmux session even if no state dir exists', async () => {
    await tmux.newSession({ name, cwd: at.cwd, cmd: ['bash'] });
    await kill({ name, env: at.env });
    expect(await hasSession(name)).toBe(false);
  });
});

// The process id a worker wrote down, once it has.
const pidIn = (path: string): Promise<number> =>
  until('a process id', async () =>
    Number.parseInt(await readFile(path, 'utf8').catch(() => ''), 10),
  );

describe('kill — a worker that ignores signals', () => {
  // tmux only hangs up. gemini 0.46.0 outlived that, and each kill left one
  // running with nothing on any list to show it.
  test.each([
    ['the hangup', 'HUP'],
    ['the hangup and the request to end', 'HUP TERM'],
  ])('ends one that ignores %s', async (_what, signals) => {
    const bin = join(at.root, 'stubborn.sh');
    const pidFile = join(at.root, 'pid');
    await writeFile(
      bin,
      `#!/usr/bin/env bash\ntrap '' ${signals}\necho $$ > '${pidFile}'\necho '${CLAUDE_BOX}'\nwhile :; do sleep 0.2; done\n`,
      { mode: 0o755 },
    );
    await spawnFake(at, { name, bin });
    const pid = await pidIn(pidFile);
    expect(await stillRuns(pid)).toBe(true);

    await kill({ name, env: at.env });
    const survived = await stillRuns(pid);
    if (survived) process.kill(pid, 'SIGKILL');
    expect(survived).toBe(false);
  });
});

describe('kill and the commands a worker left running', () => {
  // A CLI gives a background command a process group of its own, which a hang-up
  // of the pane does not reach.
  test('a command in a process group of its own ends with the worker', async () => {
    const pidFile = join(at.root, 'command.pid');
    const command = `set -m; sleep 600 & echo $! > ${pidFile}; wait`;
    await bareSession(name, at.env, ['bash', '-c', command]);
    const pid = await pidIn(pidFile);
    expect(isRunning(pid)).toBe(true);

    await kill({ name, env: at.env });
    expect(isRunning(pid)).toBe(false);
  });
});

describe('kill during a spawn', () => {
  test('a spawn that has no worker yet starts none after the kill', async () => {
    const settling = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const outcome = spawnFake(at, {
      name,
      deps: {
        launchFiles: {
          ...launchFiles,
          write: async () => {
            reached.resolve();
            await settling.promise;
          },
        },
      },
    }).then(
      () => 'started',
      (err: Error) => err.message,
    );
    await reached.promise;

    expect(await killMany({ names: [name], env: at.env })).toEqual([{ name, outcome: 'killed' }]);
    settling.resolve();
    expect(await outcome).toContain('was ended while it was starting');
    expect(await hasSession(name)).toBe(false);
  });

  // Its worker then runs on, on no list, with nobody to end it.
  test('a worker that a failed spawn could not end keeps its record', async () => {
    let kills = 0;
    const spawning = spawn(
      fakeOpts(at, {
        name,
        deps: {
          tmux: {
            ...tmux,
            lastWords: async () => '',
            newSession: async (...args: Parameters<typeof tmux.newSession>) => {
              await tmux.newSession(...args);
              // Until it is up it can still lose its environment to the unwind, and end.
              await until('the input box', async () =>
                (await tmux.capturePane(name, 0, at.env)).includes('❯'),
              );
              throw new Error('the server went quiet');
            },
            // The first clears what an earlier worker of the name left.
            killSession: async (...args: Parameters<typeof tmux.killSession>) => {
              kills += 1;
              if (kills > 1) throw new Error('no answer');
              await tmux.killSession(...args);
            },
          },
        },
      }),
    );
    await expect(spawning).rejects.toThrow('the server went quiet');
    expect((await status({ name, env: at.env }))[0]?.alive).toBe(true);
  });
});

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

/**
 * `kill` leaves a tombstone (jahala/umbel#73).
 *
 * The callers that kill a worker are the ones that most need its record: a
 * conductor kills on failure, and on 2026-09-08 that erased the only account of
 * why two codex workers died. So `kill` reads the pane while it is still there,
 * writes `events/dead` with how the session ended, and keeps the directory.
 * `--purge` is the opt-out for callers that want the space back.
 *
 * What survives is what a post-mortem asks for: `capture` answers from the pane
 * while it remains and from the record once the pane is gone, and `logs`,
 * `actions` and `read` keep answering out of the kept directory, as `status
 * <name>` always has (umbel#65).
 *
 * Driven through the CLI face, because `--purge` is part of the contract and the
 * answers a post-mortem reads are the ones printed.
 */
// A worker whose one turn ended this way.
async function workedTo(reason: WaitReason, fake: Record<string, string> = {}): Promise<void> {
  await spawnFake(at, { name, env: fake });
  const { sinceMtime } = await send({ name, prompt: 'hello', env: at.env });
  const result = await waitFor({ name, sinceMtime, env: at.env, timeoutMs: 30_000 });
  expect(result.reason).toBe(reason);
}

// No hook fires, so `wait` finds the dead pane and writes the record that the kill
// must not throw away.
const diedMidTurn = () =>
  workedTo('dead', { FAKE_CLAUDE_DIE_MS: '1500', FAKE_CLAUDE_EXIT_CODE: '3' });

describe('kill — the session directory is a tombstone', () => {
  test('records how a live worker ended, with the pane read before teardown', async () => {
    await spawnFake(at, { name });

    const before = Date.now();
    expect((await cli('kill', name)).code).toBe(0);

    expect(await hasSession(name)).toBe(false);
    expect(existsSync(join(sessionDir(name, at.env), 'meta.json'))).toBe(true);

    const dead = await readDead(name, at.env);
    expect(dead?.by).toBe('kill');
    expect(dead?.at).toBeGreaterThanOrEqual(before);
    expect(dead?.at).toBeLessThanOrEqual(Date.now());
    // The pane was read while the session still stood: afterwards there is
    // nothing to read.
    expect(dead?.paneSnapshot).toContain('fake-claude ready');
  });

  test('--purge removes the session directory', async () => {
    await spawnFake(at, { name });
    expect((await cli('kill', name, '--purge')).code).toBe(0);
    expect(await hasSession(name)).toBe(false);
    expect(existsSync(sessionDir(name, at.env))).toBe(false);
  });

  test('keeps what wait already observed and adds who did the killing', async () => {
    await diedMidTurn();
    expect((await cli('kill', name)).code).toBe(0);

    const dead = await readDead(name, at.env);
    expect(dead?.by).toBe('kill');
    // The exit status and the dying screen are the worker's, not the kill's;
    // the kill only adds its own hand to the record.
    expect(dead?.exitCode).toBe(3);
    expect(dead?.paneSnapshot).toContain('dying now');
  });
});

describe('capture — a dead worker still shows its last screen', () => {
  test('from the pane while it remains, from events/dead once it is gone', async () => {
    await diedMidTurn();
    expect(await cli('capture', name)).toMatchObject({
      code: 0,
      stdout: expect.stringContaining('dying now'),
    });

    expect((await cli('kill', name)).code).toBe(0);

    // The answer is a record, not a live pane, and says which.
    expect(await cli('capture', name)).toMatchObject({
      code: 0,
      stdout: expect.stringContaining('dying now'),
      stderr: expect.stringContaining('events/dead'),
    });
  });
});

describe('a killed session still answers for the turn it did', () => {
  test('logs, actions, read and status all answer after the kill', async () => {
    await workedTo('stop');
    expect((await cli('kill', name)).code).toBe(0);

    const answers = async (verb: string): Promise<string> => {
      const { code, stdout } = await cli(verb, name);
      expect(code).toBe(0);
      return stdout;
    };
    const listed = await answers('status');
    expect(listed).toContain(name);
    expect(listed).toContain('dead');
    // stop.sh appends "<nanosecond timestamp> stop" per end-of-turn.
    expect((await answers('logs')).trim()).toMatch(/^\d+ stop$/m);
    expect(await answers('actions')).toContain('Response to: hello');
    expect(await answers('read')).toContain('Response to: hello');
  });
});
