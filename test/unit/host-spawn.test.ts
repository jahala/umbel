import { describe, expect, test } from 'bun:test';
import type { HostAnswer } from '../../src/adapters/host-exec.ts';
import type { ExecHost } from '../../src/core/host.ts';
import { WorkerOptionsSchema } from '../../src/core/worker-options.ts';
import { parseVerb } from '../../src/faces/argv.ts';
import { VERB_HELP } from '../../src/faces/verb-help.ts';
import { VerbSchemas } from '../../src/faces/verbs.ts';
import { spawnOn } from '../../src/operations/hosts/spawn.ts';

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
