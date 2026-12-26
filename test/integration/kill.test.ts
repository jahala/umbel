import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as launchFiles from '../../src/adapters/launch-files.ts';
import { isRunning } from '../../src/adapters/procs.ts';
import { sessionDir } from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { kill, killMany } from '../../src/operations/cleanup/kill.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { status } from '../../src/operations/views/status.ts';
import { bench } from '../support/bench.ts';
import { CLAUDE_BOX } from '../support/claude-screen.ts';
import { fakeOpts, spawnFake } from '../support/fakes.ts';
import { stillRuns } from '../support/procs.ts';
import { bareSession, recordedSession } from '../support/session.ts';
import { hasSession } from '../support/tmux.ts';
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
