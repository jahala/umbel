import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { MAIN, type Run, umbel, withEnv } from '../support/cli.ts';
import { FAKE, FIXTURES, fakeEnv, namedInEnv } from '../support/fakes.ts';
import { mcpTools } from '../support/mcp.ts';

/**
 * The host seam's contract: a worker on another host answers every verb the way
 * a local worker does. The same scenarios run twice through the CLI, one verb
 * per subprocess as a caller drives them: once on this machine's state root,
 * once on an exec host, a second umbel with its own state root reached through
 * a command prefix. The two runs are compared field by field; only the fields
 * that must differ (names, paths, timestamps, the host) are set aside.
 *
 * Any other kind of host has to pass the same suite.
 */
const LIMIT = join(FIXTURES, 'refused/claude-2.1.358-usage-limit.json');
const HOST_UNREACHABLE_EXIT = 69;

// One for the whole file: the scenarios share the two state roots, so every worker
// has a name of its own.
const at = bench('describe');
const hostState = (): string => join(at.root, 'host');
// One step of a scenario as the caller sees it: the exit code and the JSON the
// verb printed.
interface Step {
  code: number;
  json: unknown;
}

function stepOf(r: Run): Step {
  const line = r.stdout.trim().split('\n').at(-1) ?? '';
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    json = { unparsed: r.stdout, stderr: r.stderr };
  }
  return { code: r.code, json };
}

interface Target {
  label: 'local' | 'host';
  // The state root the worker lives in.
  state: string;
  cwd: string;
  spawnFlags: string[];
}

function localTarget(cwd: string): Target {
  return { label: 'local', state: at.state, cwd, spawnFlags: [] };
}

function hostTarget(cwd: string, host = 't'): Target {
  return { label: 'host', state: hostState(), cwd, spawnFlags: ['--host', host] };
}

// The caller always runs on the local state root. The fake's settings reach the
// worker by name, and for a host worker they name the host's paths.
function callerEnv(target: Target, fake: Record<string, string> = {}): Record<string, string> {
  return {
    ...at.env,
    UMBEL_CLAUDE_BIN: FAKE.claude,
    ...fakeEnv('claude', { root: at.root, state: target.state }),
    ...fake,
  };
}

async function spawnWorker(
  target: Target,
  name: string,
  fake: Record<string, string> = {},
): Promise<{ env: Record<string, string>; spawned: Step }> {
  await mkdir(target.cwd, { recursive: true });
  const env = callerEnv(target, fake);
  const r = await umbel(
    [
      'spawn',
      '--json',
      '--name',
      name,
      '--cwd',
      target.cwd,
      ...target.spawnFlags,
      ...namedInEnv(env),
    ],
    env,
  );
  expect(r.stderr).toBe('');
  return { env, spawned: stepOf(r) };
}

async function sendAndWait(
  name: string,
  prompt: string,
  env: Record<string, string>,
  waitFlags: string[] = ['--timeout', '30s'],
): Promise<{ sent: Step; waited: Step }> {
  const sent = stepOf(await umbel(['send', '--json', name, prompt], env));
  const since = (sent.json as { sinceMtime?: number }).sinceMtime ?? 0;
  const waited = stepOf(
    await umbel(['wait', '--json', name, '--since', String(since), ...waitFlags], env),
  );
  return { sent, waited };
}

// Values that must differ between the two runs: who the worker is, where it
// lives, and when things happened. Presence and type still count.
const VARYING_KEYS = new Set([
  'name',
  'cwd',
  'createdAt',
  'jsonlPath',
  'lastActivityAt',
  'sinceMtime',
  'at',
  'host',
]);

function normalize(value: unknown, target: Target, name: string): unknown {
  if (typeof value === 'string') {
    return (
      value
        .replaceAll(target.cwd, '<cwd>')
        .replaceAll(target.state, '<state>')
        .replaceAll(name, '<name>')
        .replace(/^\d{19} /gm, '<ns> ')
        // tmux stamps a dead pane with the wall-clock time of the death.
        .replace(/^(Pane is dead \(status \d+), [^)]*\)/gm, '$1, <time>)')
    );
  }
  if (Array.isArray(value)) return value.map((v) => normalize(v, target, name));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        VARYING_KEYS.has(k) ? `<${typeof v}>` : normalize(v, target, name),
      ]),
    );
  }
  return value;
}

type Scenario = (target: Target, name: string) => Promise<Record<string, Step>>;

// Runs a scenario on both hosts at once and returns both normalized records.
async function onBoth(
  tag: string,
  scenario: Scenario,
): Promise<{ local: Record<string, unknown>; host: Record<string, unknown> }> {
  const localName = `l-${tag}`;
  const hostName = `r-${tag}`;
  const local = localTarget(join(at.root, `cwd-l-${tag}`));
  const host = hostTarget(join(at.root, `cwd-r-${tag}`));
  const [l, r] = await Promise.all([scenario(local, localName), scenario(host, hostName)]);
  return {
    local: normalize(l, local, localName) as Record<string, unknown>,
    host: normalize(r, host, hostName) as Record<string, unknown>,
  };
}

beforeAll(async () => {
  const added = await umbel(
    ['host', 'add', 't', '--command', 'env', `UMBEL_STATE=${hostState()}`, 'bun', 'run', MAIN],
    at.env,
  );
  expect(added).toMatchObject({ code: 0, stderr: '' });
});

describe('a worker on an exec host answers as a local worker does', () => {
  test('host ls lists the host and its command', async () => {
    const r = await umbel(['host', 'ls', '--json'], at.env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([
      {
        kind: 'exec',
        name: 't',
        command: ['env', `UMBEL_STATE=${hostState()}`, 'bun', 'run', MAIN],
      },
    ]);
  });

  test('spawn, send, wait (stop), read, actions, diff, status, capture, logs, kill, prune', async () => {
    const { local, host } = await onBoth('turns', async (target, name) => {
      const { env, spawned } = await spawnWorker(target, name);
      const first = await sendAndWait(name, 'hello', env);
      const read = stepOf(await umbel(['read', '--json', name], env));
      const actions = stepOf(await umbel(['actions', '--json', name], env));
      const second = await sendAndWait(name, 'again', env);
      const diff = stepOf(await umbel(['diff', '--json', name], env));
      const status = stepOf(await umbel(['status', '--json', name], env));
      const capture = stepOf(await umbel(['capture', '--json', '--lines', '5', name], env));
      const logs = stepOf(await umbel(['logs', '--json', name], env));
      const killed = stepOf(await umbel(['kill', '--json', name], env));
      const afterKill = stepOf(await umbel(['status', '--json', name], env));
      const pruned = stepOf(await umbel(['prune', '--json', name], env));
      return {
        spawned,
        sent: first.sent,
        waited: first.waited,
        read,
        actions,
        sentAgain: second.sent,
        waitedAgain: second.waited,
        diff,
        status,
        capture,
        logs,
        killed,
        afterKill,
        pruned,
      };
    });
    expect(host).toEqual(local);
    // The scenario did what it says, on both hosts.
    expect(local.waited).toEqual({ code: 0, json: { reason: 'stop', runningCommands: [] } });
    expect(local.read).toEqual({ code: 0, json: { text: 'Thinking...Response to: hello' } });
    expect((local.killed as Step).json).toEqual([{ name: '<string>', outcome: 'killed' }]);
    // The prune took the host session's record with it, as it took the directory.
    expect(existsSync(join(at.state, 'remote', 'r-turns.json'))).toBe(false);
  });

  test('wait settles input when the worker is at its usage limit', async () => {
    const { local, host } = await onBoth('input', async (target, name) => {
      const { env } = await spawnWorker(target, name, {
        FAKE_CLAUDE_REFUSED: LIMIT,
      });
      const { waited } = await sendAndWait(name, 'go', env);
      await umbel(['kill', name], env);
      return { waited };
    });
    expect(host).toEqual(local);
    expect((local.waited as Step).code).toBe(126);
    expect((local.waited as Step).json).toMatchObject({ reason: 'input' });
  });

  test('wait settles dead when the worker dies mid-turn', async () => {
    const { local, host } = await onBoth('dead', async (target, name) => {
      const { env } = await spawnWorker(target, name, {
        FAKE_CLAUDE_DIE_MS: '1000',
        FAKE_CLAUDE_EXIT_CODE: '3',
      });
      const { waited } = await sendAndWait(name, 'go', env);
      return { waited };
    });
    expect(host).toEqual(local);
    expect((local.waited as Step).code).toBe(125);
    expect((local.waited as Step).json).toMatchObject({ reason: 'dead', exitCode: 3 });
  });

  test('wait settles timeout at the caller deadline', async () => {
    const { local, host } = await onBoth('slow', async (target, name) => {
      const { env } = await spawnWorker(target, name, { FAKE_CLAUDE_DELAY: '30000' });
      const { waited } = await sendAndWait(name, 'go', env, ['--timeout', '3s']);
      await umbel(['kill', name], env);
      // The pane differs by the worker's own name only; the reason and code are
      // the contract.
      const json = waited.json as { reason: string };
      return { waited: { code: waited.code, json: { reason: json.reason } } };
    });
    expect(host).toEqual(local);
    expect(local.waited).toEqual({ code: 124, json: { reason: 'timeout' } });
  });

  // The host's own system holds the worker to it, so the option has to arrive.
  test('a read-only spawn is read-only on the host too', async () => {
    const reader = hostTarget(join(at.root, 'cwd-r-ro'));
    const name = 'r-ro';
    const { spawned } = await spawnWorker(
      { ...reader, spawnFlags: [...reader.spawnFlags, '--read-only'] },
      name,
    );
    expect(spawned.code).toBe(0);
    expect(spawned.json).toMatchObject({
      session: { scratch: join(hostState(), 'sessions', name, 'scratch') },
    });
  });

  test('a clean spawn is clean on the host too', async () => {
    const reader = hostTarget(join(at.root, 'cwd-r-clean'));
    const { spawned } = await spawnWorker(
      { ...reader, spawnFlags: [...reader.spawnFlags, '--clean'] },
      'r-clean',
    );
    expect(spawned.code).toBe(0);
    expect(spawned.json).toMatchObject({ session: { clean: true } });
  });

  test('ls lists both hosts with a host field and a HOST column', async () => {
    const localName = 'l-ls';
    const hostName = 'r-ls';
    const l = await spawnWorker(localTarget(join(at.root, 'cwd-l-ls')), localName);
    await spawnWorker(hostTarget(join(at.root, 'cwd-r-ls')), hostName);
    const listed = await umbel(['ls', '--json'], l.env);
    expect(listed.code).toBe(0);
    const entries = JSON.parse(listed.stdout) as Array<{ name: string; host: string }>;
    const ours = entries
      .filter((e) => e.name === localName || e.name === hostName)
      .map((e) => ({ name: e.name, host: e.host }));
    expect(ours).toEqual([
      { name: localName, host: 'local' },
      { name: hostName, host: 't' },
    ]);
    const table = await umbel(['ls'], l.env);
    expect(table.stdout.split('\n')[0]).toMatch(/^NAME\s+HOST\s+STATUS/);
    expect(table.stdout).toMatch(new RegExp(`${hostName}\\s+t\\s+`));
    await umbel(['kill', localName, hostName], l.env);
  });
});

describe('the MCP face and workflows follow a session to its host', () => {
  test('umbel_spawn with host, then send, wait, read, status and kill over MCP', async () => {
    const target = hostTarget(join(at.root, 'cwd-r-mcp'));
    await mkdir(target.cwd, { recursive: true });
    const vars = callerEnv(target);
    const name = 'r-mcp';
    // The host command inherits this process's environment, which is where an
    // in-process MCP caller's worker variables come from.
    await withEnv(vars, async () => {
      const tools = await mcpTools({ env: at.env });
      const fake = Object.fromEntries(
        Object.keys(vars)
          .filter((k) => k.startsWith('FAKE_'))
          .map((k) => [k, { fromEnv: k }]),
      );
      const text = (r: { content: Array<{ text: string }> }): string => r.content[0]?.text ?? '';
      const spawned = await tools.umbel_spawn({ name, cwd: target.cwd, host: 't', env: fake });
      expect(JSON.parse(text(spawned))).toEqual({ name });
      const sent = JSON.parse(text(await tools.umbel_send({ name, prompt: 'hello' })));
      const waited = await tools.umbel_wait({
        name,
        until: 'stop',
        timeout: '30s',
        sinceMtime: sent.sinceMtime,
      });
      expect(JSON.parse(text(waited))).toEqual({ reason: 'stop', runningCommands: [] });
      expect(text(await tools.umbel_read({ name }))).toBe('Thinking...Response to: hello');
      const listed = JSON.parse(text(await tools.umbel_status())) as Array<{
        name: string;
        host: string;
      }>;
      expect(listed.find((e) => e.name === name)?.host).toBe('t');
      const killed = JSON.parse(
        text(await tools.umbel_kill({ names: [name], dryRun: false, purge: true })),
      );
      expect(killed).toEqual([{ name, outcome: 'killed' }]);
    });
    expect(existsSync(join(at.state, 'remote', `${name}.json`))).toBe(false);
  });

  test('a workflow worker with host runs there and hands back its answer', async () => {
    const target = hostTarget(join(at.root, 'cwd-r-wf'));
    await mkdir(target.cwd, { recursive: true });
    const env = callerEnv(target);
    const fakeEnv = Object.keys(env)
      .filter((k) => k.startsWith('FAKE_'))
      .map((k) => `      ${k}: { fromEnv: ${k} }`);
    const file = join(at.root, 'wf.yaml');
    await writeFile(
      file,
      [
        'workers:',
        '  reviewer:',
        `    cwd: ${target.cwd}`,
        '    host: t',
        '    env:',
        ...fakeEnv,
        'steps:',
        '  - run: reviewer',
        '    prompt: hi',
        '    outputs:',
        '      answer: assistant_last_message',
        '',
      ].join('\n'),
    );
    const r = await umbel(['run', file], env);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    const runId = /runId=(\S+)/.exec(r.stdout)?.[1] ?? '';
    const answer = await Bun.file(
      join(at.state, 'workflows', runId, 'outputs', 'reviewer', 'answer'),
    ).text();
    expect(answer).toBe('Thinking...Response to: hi');
  });
});

describe('one name, one host', () => {
  test('a name in use on one host is refused on the other, and attach is refused remotely', async () => {
    const localName = 'l-own';
    const hostName = 'r-own';
    const l = await spawnWorker(localTarget(join(at.root, 'cwd-l-own')), localName);
    const h = await spawnWorker(hostTarget(join(at.root, 'cwd-r-own')), hostName);

    const onHost = await umbel(
      ['spawn', '--name', localName, '--host', 't', '--cwd', at.root],
      l.env,
    );
    expect(onHost.code).toBe(2);
    // The reason counts: this host shares our tmux, which refuses the name too.
    expect(onHost.stderr).toContain(`${localName} is in use on host 'local'`);

    const here = await umbel(['spawn', '--name', hostName, '--cwd', at.root], h.env);
    expect(here.code).toBe(2);
    expect(here.stderr).toContain(`${hostName} is in use on host 't'`);

    const attached = await umbel(['attach', hostName], h.env);
    expect(attached.code).toBe(2);
    expect(attached.stderr).toContain("host 't'");

    await umbel(['kill', localName, hostName], l.env);
  });

  test('a literal --env value is refused for a host spawn; it would travel on a command line', async () => {
    const env = callerEnv(hostTarget(at.root));
    const r = await umbel(
      ['spawn', '--name', 'r-lit', '--host', 't', '--cwd', at.root, '--env', 'K=secret'],
      env,
    );
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--env K');
    expect(r.stderr).not.toContain('secret');
  });
});

describe('an unreachable host', () => {
  test('a host command that cannot run is a typed error with its own exit code', async () => {
    const env = at.env;
    const added = await umbel(
      ['host', 'add', 'gone', '--command', join(at.root, 'no-such-umbel')],
      env,
    );
    expect(added.code).toBe(0);
    const r = await umbel(['spawn', '--name', 'r-gone', '--host', 'gone', '--cwd', at.root], {
      ...env,
      UMBEL_CLAUDE_BIN: FAKE.claude,
    });
    expect(r.code).toBe(HOST_UNREACHABLE_EXIT);
    expect(r.stderr).toContain("host 'gone'");
    const removed = await umbel(['host', 'rm', 'gone'], env);
    expect(removed.code).toBe(0);
  });

  // The worker then ran on the host with nobody here who knew of it.
  test('a spawn whose answer is lost leaves a worker that can be found and ended', async () => {
    const script = join(at.root, 'lost-answer.sh');
    await writeFile(
      script,
      [
        '#!/usr/bin/env bash',
        `if [ "$1" != spawn ]; then exec env UMBEL_STATE="${hostState()}" bun run "${MAIN}" "$@"; fi`,
        `env UMBEL_STATE="${hostState()}" bun run "${MAIN}" "$@" >/dev/null 2>&1`,
        'echo "connection lost" >&2',
        'exit 255',
        '',
      ].join('\n'),
    );
    const target = hostTarget(join(at.root, 'cwd-lost'), 'lossy');
    await mkdir(target.cwd);
    const env = callerEnv(target);
    await umbel(['host', 'add', 'lossy', '--command', 'bash', script], env);

    const spawned = await umbel(
      ['spawn', '--host', 'lossy', '--cwd', target.cwd, ...namedInEnv(env)],
      env,
    );
    expect(spawned.code).toBe(HOST_UNREACHABLE_EXIT);
    const name = /umbel kill (\S+)/.exec(spawned.stderr)?.[1] ?? '';
    const [entry] = JSON.parse((await umbel(['status', '--json', name], env)).stdout);
    expect(entry).toMatchObject({ name, host: 'lossy', alive: true });

    expect((await umbel(['kill', '--purge', name], env)).stdout).toContain(`killed ${name}`);
    expect((await umbel(['host', 'rm', 'lossy'], env)).code).toBe(0);
  });

  test('a dropped wait round costs one round; a host that stays down ends the wait', async () => {
    // A host whose command fails while a marker file exists: `once` fails one
    // call and clears itself, `down` fails every call.
    const script = join(at.root, 'flaky.sh');
    await writeFile(
      script,
      [
        '#!/usr/bin/env bash',
        `if [ -e "${at.root}/down" ]; then echo "connection lost" >&2; exit 255; fi`,
        `if [ -e "${at.root}/once" ]; then mv "${at.root}/once" "${at.root}/once.used"; echo "connection lost" >&2; exit 255; fi`,
        `exec env UMBEL_STATE="${hostState()}" bun run "${MAIN}" "$@"`,
        '',
      ].join('\n'),
    );
    const base = at.env;
    expect((await umbel(['host', 'add', 'flaky', '--command', 'bash', script], base)).code).toBe(0);

    const name = 'r-flaky';
    const target = hostTarget(join(at.root, 'cwd-flaky'), 'flaky');
    const { env } = await spawnWorker(target, name, { FAKE_CLAUDE_DELAY: '2000' });

    const sent = stepOf(await umbel(['send', '--json', name, 'hello'], env));
    expect(sent.code).toBe(0);
    const since = String((sent.json as { sinceMtime: number }).sinceMtime);
    await writeFile(join(at.root, 'once'), '');
    const survived = await umbel(
      ['wait', '--json', name, '--since', since, '--timeout', '30s'],
      env,
    );
    expect(survived.stderr).toBe('');
    expect(stepOf(survived)).toEqual({ code: 0, json: { reason: 'stop', runningCommands: [] } });

    await writeFile(join(at.root, 'down'), '');
    const down = await umbel(['wait', '--json', name, '--timeout', '30s'], env);
    expect(down.code).toBe(HOST_UNREACHABLE_EXIT);
    expect(down.stderr).toContain("host 'flaky'");
    expect(down.stderr).toContain('connection lost');

    // A listing still answers for the hosts that do, and says which did not.
    const listed = await umbel(['ls', '--json'], env);
    expect(listed.code).toBe(HOST_UNREACHABLE_EXIT);
    const names = (JSON.parse(listed.stdout) as Array<{ name: string }>).map((e) => e.name);
    expect(names).not.toContain(name);
    expect(listed.stderr).toContain("host 'flaky'");

    // A kill still ends the workers it can reach, and says which it could not.
    const near = 'r-near';
    await spawnWorker(localTarget(join(at.root, 'cwd-near')), near);
    const killed = await umbel(['kill', '--json', name, near], env);
    expect(killed.code).toBe(HOST_UNREACHABLE_EXIT);
    expect(JSON.parse(killed.stdout)).toEqual([
      { name, outcome: 'failed', error: expect.stringContaining('connection lost') },
      { name: near, outcome: 'killed' },
    ]);

    // A host that is gone for good cannot prune its own sessions, so rm
    // refuses until told to drop their records.
    expect((await umbel(['host', 'rm', 'flaky'], base)).code).toBe(2);
    const forced = await umbel(['host', 'rm', '--force', 'flaky'], base);
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain(`dropped record ${name}`);
    expect(existsSync(join(at.state, 'remote', `${name}.json`))).toBe(false);
  });
});

// Last in the file: a plain prune sweeps every dead session this state root
// knows, so it runs after the scenarios that keep theirs.
describe('a plain prune', () => {
  test('sweeps a dead session on a host and its record, as it sweeps a local one', async () => {
    const host = hostTarget(join(at.root, 'cwd-r-sweep'));
    const name = 'r-sweep';
    const { env } = await spawnWorker(host, name);
    expect((await umbel(['kill', '--json', name], env)).code).toBe(0);
    expect(existsSync(join(at.state, 'remote', `${name}.json`))).toBe(true);

    const pruned = await umbel(['prune', '--json'], env);

    expect(pruned.code).toBe(0);
    expect((stepOf(pruned).json as { removed: string[] }).removed).toContain(name);
    expect(existsSync(join(at.state, 'remote', `${name}.json`))).toBe(false);
    expect(existsSync(join(hostState(), 'sessions', name))).toBe(false);
  });
});
