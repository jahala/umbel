import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { HostAnswer } from '../../src/adapters/host-exec.ts';
import { HostUnreachableError } from '../../src/core/errors.ts';
import type { ExecHost } from '../../src/core/host.ts';
import { WorkerOptionsSchema } from '../../src/core/worker-options.ts';
import { parseVerb } from '../../src/faces/argv.ts';
import { VERB_HELP } from '../../src/faces/verb-help.ts';
import { VerbSchemas } from '../../src/faces/verbs.ts';
import { spawnOn } from '../../src/operations/hosts/spawn.ts';
import { remoteWait } from '../../src/operations/hosts/wait.ts';
import { bench } from '../support/bench.ts';
import { until } from '../support/until.ts';

const at = bench();

// ---------------------------------------------------------------------------
// A remote wait runs in rounds, each one a wait on the host. The host here is a
// scripted stand-in for the transport; what is under test is the loop.
// ---------------------------------------------------------------------------

const HOST: ExecHost = { kind: 'exec', name: 't', command: ['umbel'] };

function scriptedHost(answers: unknown[]) {
  const calls: string[][] = [];
  const hostExec = {
    callHost: async (_host: ExecHost, args: readonly string[]): Promise<HostAnswer> => {
      calls.push([...args]);
      const json = answers.shift();
      if (json === undefined) throw new Error('the script ran out of answers');
      return { json, exitCode: 0 };
    },
  };
  return { calls, hostExec };
}

describe('remoteWait runs in rounds', () => {
  test('every round carries the caller baseline, and a prompt ends the wait', async () => {
    const { calls, hostExec } = scriptedHost([
      { reason: 'timeout' },
      { reason: 'input', inputReason: 'permission', message: 'Allow Bash(ls)?' },
    ]);

    const result = await remoteWait(
      { host: HOST, name: 'w1', session: 'w1' },
      { name: 'w1', sinceMtime: 99, timeoutMs: 600_000, deps: { hostExec } as never },
    );

    expect(result).toMatchObject({ stopped: false, reason: 'input', message: 'Allow Bash(ls)?' });
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call).toContain('--since=99');
  });

  // A host reads a relative path from its own directory, which is not the
  // caller's: the wait would watch a file that nothing ever writes.
  test('a relative file is refused before the host is asked', async () => {
    const { calls, hostExec } = scriptedHost([]);
    const wait = remoteWait(
      { host: HOST, name: 'w1', session: 'w1' },
      { name: 'w1', condition: { file: 'out.md' }, deps: { hostExec } as never },
    );
    await expect(wait).rejects.toThrow("needs the file's full path there; got 'out.md'");
    expect(calls).toEqual([]);
  });
});

describe('remoteWait and a host that comes and goes', () => {
  // The host marks a prompt as told once it has answered, so the answer that was
  // lost on the way is not given again.
  test('a prompt in an answer that was lost is still reported', async () => {
    const calls: string[] = [];
    const hostExec = {
      callHost: async (_host: ExecHost, [verb = '']: readonly string[]): Promise<HostAnswer> => {
        calls.push(verb);
        if (calls.length === 1) throw new HostUnreachableError('t', 'connection lost');
        const worker = {
          name: 'w1',
          alive: true,
          state: 'input',
          cwd: '/w',
          needsInput: true,
          needsInputReason: 'permission',
        };
        return { json: verb === 'status' ? [worker] : { reason: 'timeout' }, exitCode: 0 };
      },
    };
    const result = await remoteWait(
      { host: HOST, name: 'w1', session: 'w1' },
      { name: 'w1', timeoutMs: 5_000, deps: { hostExec } as never },
    );
    expect(result).toMatchObject({ stopped: false, reason: 'input', inputReason: 'permission' });
    expect(result.message).toContain('umbel capture w1');
    expect(calls).toEqual(['wait', 'status']);
  });

  test('a wait that is called off ends at once, and its call to the host with it', async () => {
    const calledOff = new AbortController();
    const asked = join(at.root, 'asked');
    const command = ['sh', '-c', `touch ${asked}; exec sleep 600`];
    const waiting = remoteWait(
      { host: { kind: 'exec', name: 't', command }, name: 'w1', session: 'w1' },
      { name: 'w1', signal: calledOff.signal },
    );
    await until('the call to the host', () => existsSync(asked));
    calledOff.abort();
    expect((await waiting).reason).toBe('aborted');
  });
});

describe('spawn on a host', () => {
  // A worker on a host is started by that host's own umbel, from a command line. An
  // option lost on the way starts a worker with more rights than the caller gave it:
  // one that may write, or that a person's own tools and memory reach.

  const HOST: ExecHost = { kind: 'exec', name: 'box', command: ['umbel'] };

  const OPTIONS = {
    provider: 'claude',
    model: 'sonnet',
    allowedTools: 'Read Grep',
    permissionMode: 'plan',
    unattended: true,
    readOnly: true,
    clean: true,
    env: { TOKEN: { fromEnv: 'TOKEN' } },
  } as const;

  test('the options below are all there are', () => {
    expect([...Object.keys(OPTIONS), 'host'].sort()).toEqual(
      Object.keys(WorkerOptionsSchema.shape).sort(),
    );
  });

  describe('spawnOn a host', () => {
    test('the umbel there reads back every option the caller gave', async () => {
      let asked: readonly string[] = [];
      const session = { name: 'w1', cwd: '/w', anonymous: false, createdAt: 1 };
      const deps = {
        hostState: {
          readRemote: async () => undefined,
          writeRemote: async () => undefined,
          removeRemote: async () => undefined,
        },
        hostExec: {
          callHost: async (_: ExecHost, args: readonly string[]): Promise<HostAnswer> => {
            asked = args;
            return { json: { session }, exitCode: 0 };
          },
        },
      };

      const { env, ...options } = OPTIONS;
      await spawnOn(HOST, { ...options, workerEnv: env, cwd: '/w', deps: deps as never });

      const [verb, ...argv] = asked;
      expect(verb).toBe('spawn');
      const { args } = parseVerb('spawn', VERB_HELP.spawn, VerbSchemas.spawn, argv);
      expect(args).toMatchObject({ ...OPTIONS, cwd: '/w' });
    });
  });
});
