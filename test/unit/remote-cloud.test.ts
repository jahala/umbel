import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as hostState from '../../src/adapters/host-state.ts';
import { placeholderFor } from '../../src/core/cloud-secrets.ts';
import type { CloudHost, HostAnswer } from '../../src/core/host.ts';
import {
  killEverywhere,
  pruneEverywhere,
  spawnOn,
  statusEverywhere,
} from '../../src/operations/remote.ts';

// ---------------------------------------------------------------------------
// One paired Worker serves many boxes: each worker spawned on a cloud host gets
// its own box, named after its session, and every later verb on that session
// goes to that box. The transport is a scripted stand-in that answers as the
// box's umbel would; what is under test is which box each call names and what
// a spawn sends. The state root is a real directory.
// ---------------------------------------------------------------------------

const HOST: CloudHost = {
  kind: 'cloud',
  name: 'c1',
  url: 'https://umbel-cloud.example.workers.dev',
};

interface Call {
  box: string;
  args: string[];
  env: Record<string, string>;
}

function sessionJson(name: string) {
  return {
    session: {
      name,
      cwd: '/home/umbel/work',
      provider: 'claude',
      providerFiles: [],
      anonymous: false,
      createdAt: 1,
      jsonlPath: null,
    },
    jsonlPath: '',
  };
}

function scriptedCloud(held: string[] = []) {
  const calls: Call[] = [];
  const hostCloud = {
    secretNames: async (): Promise<Set<string>> => new Set(held),
    callHost: async (
      _host: CloudHost,
      box: string,
      args: readonly string[],
      _timeoutMs?: number,
      env: Readonly<Record<string, string>> = {},
    ): Promise<HostAnswer> => {
      calls.push({ box, args: [...args], env: { ...env } });
      const verb = args[0];
      const name = args.find((a) => a.startsWith('--name='))?.slice('--name='.length) ?? box;
      if (verb === 'spawn') return { json: sessionJson(name), exitCode: 0 };
      if (verb === 'status') {
        return {
          json: [{ name: box, alive: true, state: 'idle', cwd: '/w', runningCommands: [] }],
          exitCode: 0,
        };
      }
      if (verb === 'kill') return { json: [{ name: box, outcome: 'killed' }], exitCode: 0 };
      if (verb === 'prune') {
        return { json: { removed: [box], kept: [], live: [], notFound: [] }, exitCode: 0 };
      }
      throw new Error(`the script has no answer for ${verb}`);
    },
  };
  return { calls, hostCloud };
}

let state = '';
let env: Record<string, string> = {};

beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), 'umbel-remote-cloud-'));
  env = { UMBEL_STATE: state };
  await hostState.writeHosts([HOST], env);
});

afterEach(async () => {
  await rm(state, { recursive: true, force: true });
});

describe('one box per worker on a cloud host', () => {
  test('two spawns on one host make two boxes, each named after its session', async () => {
    const { calls, hostCloud } = scriptedCloud();
    const deps = { hostCloud } as never;

    await spawnOn(HOST, { name: 'w1', cwd: '/home/umbel/work', env, deps });
    await spawnOn(HOST, { name: 'w2', cwd: '/home/umbel/work', env, deps });

    expect(calls.map((c) => [c.box, c.args[0]])).toEqual([
      ['w1', 'spawn'],
      ['w2', 'spawn'],
    ]);
    expect(await hostState.readRemote('w1', env)).toEqual({ host: 'c1', session: 'w1' });
    expect(await hostState.readRemote('w2', env)).toEqual({ host: 'c1', session: 'w2' });
  });

  test('an unnamed spawn is named here, so its box and its session share the name', async () => {
    const { calls, hostCloud } = scriptedCloud();

    const result = await spawnOn(HOST, {
      cwd: '/home/umbel/work',
      env,
      deps: { hostCloud } as never,
    });

    const box = calls[0]?.box ?? '';
    expect(box).toMatch(/^anon-[a-z0-9]+$/);
    expect(calls[0]?.args).toContain(`--name=${box}`);
    expect(String(result.session.name)).toBe(box);
  });

  test('a spawn sends a held secret as its placeholder and a plain variable by value', async () => {
    const { calls, hostCloud } = scriptedCloud(['ANTHROPIC_AUTH_TOKEN']);
    process.env.UMBEL_TEST_PLAIN_VAR = 'plain';
    try {
      await spawnOn(HOST, {
        name: 'w1',
        cwd: '/home/umbel/work',
        env,
        workerEnv: {
          ANTHROPIC_AUTH_TOKEN: { fromEnv: 'ANTHROPIC_AUTH_TOKEN' },
          UMBEL_TEST_PLAIN_VAR: { fromEnv: 'UMBEL_TEST_PLAIN_VAR' },
        },
        deps: { hostCloud } as never,
      });
    } finally {
      delete process.env.UMBEL_TEST_PLAIN_VAR;
    }

    expect(calls[0]?.args).toContain('--env=ANTHROPIC_AUTH_TOKEN');
    expect(calls[0]?.args).toContain('--env=UMBEL_TEST_PLAIN_VAR');
    expect(calls[0]?.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: placeholderFor('ANTHROPIC_AUTH_TOKEN'),
      UMBEL_TEST_PLAIN_VAR: 'plain',
    });
  });

  test('ls, kill and prune reach each session in its own box', async () => {
    const { calls, hostCloud } = scriptedCloud();
    const deps = { hostCloud } as never;
    await spawnOn(HOST, { name: 'w1', cwd: '/w', env, deps });
    await spawnOn(HOST, { name: 'w2', cwd: '/w', env, deps });
    calls.length = 0;

    const listing = await statusEverywhere({ env, deps });
    expect(listing.entries.filter((e) => e.host === 'c1').map((e) => String(e.name))).toEqual([
      'w1',
      'w2',
    ]);
    await killEverywhere({ names: ['w1', 'w2'], env, deps });
    await pruneEverywhere({ names: ['w1', 'w2'], env, deps });

    expect(calls.map((c) => [c.args[0], c.box, c.args.filter((a) => /^w\d$/.test(a))])).toEqual([
      ['status', 'w1', []],
      ['status', 'w2', []],
      ['kill', 'w1', ['w1']],
      ['kill', 'w2', ['w2']],
      ['prune', 'w1', ['w1']],
      ['prune', 'w2', ['w2']],
    ]);
  });
});
