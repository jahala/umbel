/**
 * The host seam's contract: a worker on another host answers every verb the way
 * a local worker does. The same scenarios run twice through the CLI, one verb
 * per subprocess as a caller drives them: once on this machine's state root,
 * once on an exec host, a second umbel with its own state root reached through
 * a command prefix. The two runs are compared field by field; only the fields
 * that must differ (names, paths, timestamps, the host) are set aside.
 *
 * The exec host is the seam's permanent test (docs/plans/cloud-host.md, check
 * 2). With UMBEL_CONTRACT_CLOUD_HOST and _URL set, the host side is that cloud
 * host instead (check 3), each worker in its own box: its pairing token is the
 * Keychain item umbel-cloud / <host>, and the Worker runs the contract image,
 * whose `claude` is the fake (cloud/wrangler.contract.jsonc). The tests about
 * exec hosts in particular still run on exec hosts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeCwd } from '../../src/adapters/jsonl.ts';
import { killSession } from '../../src/adapters/tmux.ts';
import { CloudExecAnswerSchema, type CloudExecRequest } from '../../src/core/host.ts';
import { createMcpTools } from '../../src/faces/mcp.ts';

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FAKE_CLAUDE = join(import.meta.dir, '..', 'fixtures', 'fake-claude.sh');
const LIMIT_PANE = join(import.meta.dir, '..', 'fixtures', 'limit', 'claude-session-limit.txt');
const HOST_UNREACHABLE_EXIT = 69;

const RUN_ID = randomBytes(3).toString('hex');
const CREATED: string[] = [];

// The cloud host the host side runs on, when one is named.
const CLOUD = (() => {
  const name = process.env.UMBEL_CONTRACT_CLOUD_HOST;
  const url = process.env.UMBEL_CONTRACT_CLOUD_URL;
  return name !== undefined && url !== undefined ? { name, url } : undefined;
})();
// The box image's paths (cloud/src/box.ts, cloud/sandbox/Dockerfile).
const BOX_HOME = '/home/umbel';
const BOX_WORK = `${BOX_HOME}/work`;
const HOST = CLOUD?.name ?? 't';

let root = '';
let localState = '';
let hostState = '';
let home = '';
// Where the host side's worker directories go: under root on an exec host,
// under the box's home on a cloud host.
let hostRoot = '';

// One argv run in a worker's cloud box, as its user, for the files a scenario
// needs there. The box is named after the session that will run in it. The
// token is read from the Keychain and never printed.
async function onBox(box: string, argv: string[]): Promise<{ code: number; stdout: string }> {
  if (CLOUD === undefined) throw new Error('no cloud host is named');
  const token = Bun.spawnSync([
    'security',
    'find-generic-password',
    '-s',
    'umbel-cloud',
    '-a',
    CLOUD.name,
    '-w',
  ])
    .stdout.toString()
    .trim();
  const body: CloudExecRequest = { argv, env: {}, timeoutMs: 30_000 };
  const response = await fetch(new URL(`/box/${box}/exec`, CLOUD.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const run = CloudExecAnswerSchema.parse(await response.json());
  return { code: run.code, stdout: run.stdout };
}

// A directory where the host side's worker runs, made there: in the box the
// named session will run in, on a cloud host.
async function makeHostDir(session: string, dir: string): Promise<void> {
  if (CLOUD === undefined) {
    await mkdir(dir, { recursive: true });
    return;
  }
  expect((await onBox(session, ['mkdir', '-p', dir])).code).toBe(0);
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], env: Record<string, string>): Promise<RunResult> {
  const proc = Bun.spawn(['bun', 'run', MAIN, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code: code ?? 1, stdout, stderr };
}

// One step of a scenario as the caller sees it: the exit code and the JSON the
// verb printed.
interface Step {
  code: number;
  json: unknown;
}

function stepOf(r: RunResult): Step {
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
  // The state root the worker lives in, and the HOME its fake writes under.
  state: string;
  home: string;
  cwd: string;
  spawnFlags: string[];
  // The dialog fixture, as a path where the worker runs.
  limitPane: string;
}

function localTarget(cwd: string): Target {
  return { label: 'local', state: localState, home, cwd, spawnFlags: [], limitPane: LIMIT_PANE };
}

// An exec host on this machine, whatever host the suite drives.
function execTarget(cwd: string, host: string): Target {
  return {
    label: 'host',
    state: hostState,
    home,
    cwd,
    spawnFlags: ['--host', host],
    limitPane: LIMIT_PANE,
  };
}

// The host side: the exec host 't', or the cloud host. A worker whose name is
// made where it runs (a workflow's) cannot have a directory made for it in its
// box first, so on a cloud host it takes the box's own work tree.
function hostTarget(dir: string, named = true): Target {
  const cwd = join(hostRoot, dir);
  if (CLOUD === undefined) return execTarget(cwd, HOST);
  return {
    label: 'host',
    state: join(BOX_HOME, '.umbel'),
    home: BOX_HOME,
    cwd: named ? cwd : BOX_WORK,
    spawnFlags: ['--host', HOST],
    limitPane: '/opt/umbel-test/claude-session-limit.txt',
  };
}

// The caller always runs on the local state root. The fake's settings reach the
// worker by name (umbel#93), and for a host worker they name the host's paths.
function callerEnv(target: Target, fake: Record<string, string> = {}): Record<string, string> {
  return {
    UMBEL_STATE: localState,
    HOME: home,
    UMBEL_CLAUDE_BIN: FAKE_CLAUDE,
    FAKE_CLAUDE_JSONL_DIR: join(target.home, '.claude', 'projects', encodeCwd(target.cwd)),
    FAKE_CLAUDE_HOOK: join(target.state, 'hooks', 'stop.sh'),
    FAKE_CLAUDE_NOTIFY_HOOK: join(target.state, 'hooks', 'notify.sh'),
    ...fake,
  };
}

const passFake = (env: Record<string, string>): string[] =>
  Object.keys(env)
    .filter((k) => k.startsWith('FAKE_'))
    .flatMap((k) => ['--env', k]);

async function spawnWorker(
  target: Target,
  name: string,
  fake: Record<string, string> = {},
): Promise<{ env: Record<string, string>; spawned: Step }> {
  if (target.label === 'local' || target.state === hostState) {
    await mkdir(target.cwd, { recursive: true });
  } else {
    await makeHostDir(name, target.cwd);
  }
  const env = callerEnv(target, fake);
  CREATED.push(name);
  const r = await runCli(
    [
      'spawn',
      '--json',
      '--name',
      name,
      '--cwd',
      target.cwd,
      ...target.spawnFlags,
      ...passFake(env),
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
  const sent = stepOf(await runCli(['send', '--json', name, prompt], env));
  const since = (sent.json as { sinceMtime?: number }).sinceMtime ?? 0;
  const waited = stepOf(
    await runCli(['wait', '--json', name, '--since', String(since), ...waitFlags], env),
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
  'providerFiles',
]);

function normalize(value: unknown, target: Target, name: string): unknown {
  if (typeof value === 'string') {
    return (
      value
        .replaceAll(target.cwd, '<cwd>')
        .replaceAll(target.state, '<state>')
        .replaceAll(target.home, '<home>')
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
  const localName = `l${RUN_ID}${tag}`;
  const hostName = `r${RUN_ID}${tag}`;
  const local = localTarget(join(root, `cwd-l-${tag}`));
  const host = hostTarget(`cwd-r-${tag}`);
  const [l, r] = await Promise.all([scenario(local, localName), scenario(host, hostName)]);
  return {
    local: normalize(l, local, localName) as Record<string, unknown>,
    host: normalize(r, host, hostName) as Record<string, unknown>,
  };
}

beforeAll(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), 'umbel-host-contract-')));
  localState = join(root, 'local');
  hostState = join(root, 'host');
  home = join(root, 'home');
  await Promise.all([mkdir(localState), mkdir(hostState), mkdir(home)]);
  hostRoot = CLOUD === undefined ? root : join(BOX_HOME, `contract-${RUN_ID}`);
  const added = await runCli(
    CLOUD === undefined
      ? ['host', 'add', 't', '--command', 'env', `UMBEL_STATE=${hostState}`, 'bun', 'run', MAIN]
      : ['host', 'add', CLOUD.name, '--url', CLOUD.url],
    { UMBEL_STATE: localState, HOME: home },
  );
  expect(added.stderr).toBe('');
  expect(added.code).toBe(0);
});

afterAll(async () => {
  await Promise.all(CREATED.splice(0).map((n) => killSession(n).catch(() => undefined)));
  if (root !== '') await rm(root, { recursive: true, force: true });
});

describe('a worker on an exec host answers as a local worker does', () => {
  test('host ls lists the host and its command', async () => {
    const r = await runCli(['host', 'ls', '--json'], { UMBEL_STATE: localState, HOME: home });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([
      CLOUD === undefined
        ? {
            kind: 'exec',
            name: 't',
            command: ['env', `UMBEL_STATE=${hostState}`, 'bun', 'run', MAIN],
          }
        : { kind: 'cloud', ...CLOUD },
    ]);
  });

  test('spawn, send, wait (stop), read, actions, diff, status, capture, logs, kill, prune', async () => {
    const { local, host } = await onBoth('turns', async (target, name) => {
      const { env, spawned } = await spawnWorker(target, name);
      const first = await sendAndWait(name, 'hello', env);
      const read = stepOf(await runCli(['read', '--json', name], env));
      const actions = stepOf(await runCli(['actions', '--json', name], env));
      const second = await sendAndWait(name, 'again', env);
      const diff = stepOf(await runCli(['diff', '--json', name], env));
      const status = stepOf(await runCli(['status', '--json', name], env));
      const capture = stepOf(await runCli(['capture', '--json', '--lines', '5', name], env));
      const logs = stepOf(await runCli(['logs', '--json', name], env));
      const killed = stepOf(await runCli(['kill', '--json', name], env));
      const afterKill = stepOf(await runCli(['status', '--json', name], env));
      const pruned = stepOf(await runCli(['prune', '--json', name], env));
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
    expect(existsSync(join(localState, 'remote', `r${RUN_ID}turns.json`))).toBe(false);
  }, 120_000);

  test('wait settles input when the worker blocks on a dialog', async () => {
    const { local, host } = await onBoth('input', async (target, name) => {
      const { env } = await spawnWorker(target, name, {
        FAKE_CLAUDE_LIMIT_FILE: target.limitPane,
        FAKE_CLAUDE_LIMIT_MS: '1500',
      });
      const { waited } = await sendAndWait(name, 'go', env);
      await runCli(['kill', name], env);
      return { waited };
    });
    expect(host).toEqual(local);
    expect((local.waited as Step).code).toBe(126);
    expect((local.waited as Step).json).toMatchObject({ reason: 'input' });
  }, 90_000);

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
  }, 90_000);

  test('wait settles timeout at the caller deadline', async () => {
    const { local, host } = await onBoth('slow', async (target, name) => {
      const { env } = await spawnWorker(target, name, { FAKE_CLAUDE_DELAY: '30000' });
      const { waited } = await sendAndWait(name, 'go', env, ['--timeout', '3s']);
      await runCli(['kill', name], env);
      // The pane differs by the worker's own name only; the reason and code are
      // the contract.
      const json = waited.json as { reason: string };
      return { waited: { code: waited.code, json: { reason: json.reason } } };
    });
    expect(host).toEqual(local);
    expect(local.waited).toEqual({ code: 124, json: { reason: 'timeout' } });
  }, 90_000);

  test('ls lists both hosts with a host field and a HOST column', async () => {
    const localName = `l${RUN_ID}ls`;
    const hostName = `r${RUN_ID}ls`;
    const l = await spawnWorker(localTarget(join(root, 'cwd-l-ls')), localName);
    await spawnWorker(hostTarget('cwd-r-ls'), hostName);
    const listed = await runCli(['ls', '--json'], l.env);
    expect(listed.code).toBe(0);
    const entries = JSON.parse(listed.stdout) as Array<{ name: string; host: string }>;
    const ours = entries
      .filter((e) => e.name === localName || e.name === hostName)
      .map((e) => ({ name: e.name, host: e.host }));
    expect(ours).toEqual([
      { name: localName, host: 'local' },
      { name: hostName, host: HOST },
    ]);
    const table = await runCli(['ls'], l.env);
    expect(table.stdout.split('\n')[0]).toMatch(/^NAME\s+HOST\s+STATUS/);
    expect(table.stdout).toMatch(new RegExp(`${hostName}\\s+${HOST}\\s+`));
    await runCli(['kill', localName, hostName], l.env);
  }, 60_000);
});

describe('the MCP face and workflows follow a session to its host', () => {
  // The host command inherits this process's environment, which is where an
  // in-process MCP caller's worker variables come from.
  async function withEnv<T>(vars: Record<string, string>, body: () => Promise<T>): Promise<T> {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try {
      return await body();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  test('umbel_spawn with host, then send, wait, read, ls and kill over MCP', async () => {
    const target = hostTarget('cwd-r-mcp');
    const name = `r${RUN_ID}mcp`;
    await makeHostDir(name, target.cwd);
    const vars = callerEnv(target);
    CREATED.push(name);
    await withEnv(vars, async () => {
      const tools = createMcpTools({ env: { UMBEL_STATE: localState } });
      const fake = Object.fromEntries(
        Object.keys(vars)
          .filter((k) => k.startsWith('FAKE_'))
          .map((k) => [k, { fromEnv: k }]),
      );
      const text = (r: { content: Array<{ text: string }> }): string => r.content[0]?.text ?? '';
      const spawned = await tools.umbel_spawn({ name, cwd: target.cwd, host: HOST, env: fake });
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
      const listed = JSON.parse(text(await tools.umbel_ls({}))) as Array<{
        name: string;
        host: string;
      }>;
      expect(listed.find((e) => e.name === name)?.host).toBe(HOST);
      const killed = JSON.parse(
        text(await tools.umbel_kill({ names: [name], dryRun: false, purge: true })),
      );
      expect(killed).toEqual([{ name, outcome: 'killed' }]);
    });
    expect(existsSync(join(localState, 'remote', `${name}.json`))).toBe(false);
  }, 60_000);

  test('a workflow worker with host runs there and hands back its answer', async () => {
    const target = hostTarget('cwd-r-wf', false);
    if (CLOUD === undefined) await mkdir(target.cwd, { recursive: true });
    const env = callerEnv(target);
    const fakeEnv = Object.keys(env)
      .filter((k) => k.startsWith('FAKE_'))
      .map((k) => `      ${k}: { fromEnv: ${k} }`);
    const file = join(root, 'wf.yaml');
    await writeFile(
      file,
      [
        'workers:',
        '  reviewer:',
        `    cwd: ${target.cwd}`,
        `    host: ${HOST}`,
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
    const r = await runCli(['run', file], env);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    const runId = /runId=(\S+)/.exec(r.stdout)?.[1] ?? '';
    const answer = await Bun.file(
      join(localState, 'workflows', runId, 'outputs', 'reviewer', 'answer'),
    ).text();
    expect(answer).toBe('Thinking...Response to: hi');
  }, 60_000);
});

describe('one name, one host', () => {
  test('a name in use on one host is refused on the other, and attach is refused remotely', async () => {
    const localName = `l${RUN_ID}own`;
    const hostName = `r${RUN_ID}own`;
    const l = await spawnWorker(localTarget(join(root, 'cwd-l-own')), localName);
    const h = await spawnWorker(hostTarget('cwd-r-own'), hostName);

    const onHost = await runCli(
      ['spawn', '--name', localName, '--host', HOST, '--cwd', root],
      l.env,
    );
    expect(onHost.code).toBe(2);
    expect(onHost.stderr).toContain(localName);

    const here = await runCli(['spawn', '--name', hostName, '--cwd', root], h.env);
    expect(here.code).toBe(2);
    expect(here.stderr).toContain(hostName);

    const attached = await runCli(['attach', hostName], h.env);
    expect(attached.code).toBe(2);
    expect(attached.stderr).toContain(`host '${HOST}'`);

    await runCli(['kill', localName, hostName], l.env);
  }, 60_000);

  test('a literal --env value is refused for a host spawn; it would travel on a command line', async () => {
    const env = callerEnv(hostTarget(''));
    const r = await runCli(
      ['spawn', '--name', `r${RUN_ID}lit`, '--host', HOST, '--cwd', root, '--env', 'K=secret'],
      env,
    );
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--env K');
    expect(r.stderr).not.toContain('secret');
  });
});

describe('an unreachable host', () => {
  test('a host command that cannot run is a typed error with its own exit code', async () => {
    const env = { UMBEL_STATE: localState, HOME: home };
    const added = await runCli(
      ['host', 'add', 'gone', '--command', join(root, 'no-such-umbel')],
      env,
    );
    expect(added.code).toBe(0);
    const r = await runCli(['spawn', '--name', `r${RUN_ID}gone`, '--host', 'gone', '--cwd', root], {
      ...env,
      UMBEL_CLAUDE_BIN: FAKE_CLAUDE,
    });
    expect(r.code).toBe(HOST_UNREACHABLE_EXIT);
    expect(r.stderr).toContain("host 'gone'");
    const removed = await runCli(['host', 'rm', 'gone'], env);
    expect(removed.code).toBe(0);
  });

  test('a dropped wait round costs one round; a host that stays down ends the wait', async () => {
    // A host whose command fails while a marker file exists: `once` fails one
    // call and clears itself, `down` fails every call.
    const script = join(root, 'flaky.sh');
    await writeFile(
      script,
      [
        '#!/usr/bin/env bash',
        `if [ -e "${root}/down" ]; then echo "connection lost" >&2; exit 255; fi`,
        `if [ -e "${root}/once" ]; then mv "${root}/once" "${root}/once.used"; echo "connection lost" >&2; exit 255; fi`,
        `exec env UMBEL_STATE="${hostState}" bun run "${MAIN}" "$@"`,
        '',
      ].join('\n'),
    );
    const base = { UMBEL_STATE: localState, HOME: home };
    expect((await runCli(['host', 'add', 'flaky', '--command', 'bash', script], base)).code).toBe(
      0,
    );

    const name = `r${RUN_ID}flaky`;
    const target = execTarget(join(root, 'cwd-flaky'), 'flaky');
    const { env } = await spawnWorker(target, name, { FAKE_CLAUDE_DELAY: '2000' });

    const sent = stepOf(await runCli(['send', '--json', name, 'hello'], env));
    expect(sent.code).toBe(0);
    const since = String((sent.json as { sinceMtime: number }).sinceMtime);
    await writeFile(join(root, 'once'), '');
    const survived = await runCli(
      ['wait', '--json', name, '--since', since, '--timeout', '30s'],
      env,
    );
    expect(survived.stderr).toBe('');
    expect(stepOf(survived)).toEqual({ code: 0, json: { reason: 'stop', runningCommands: [] } });

    await writeFile(join(root, 'down'), '');
    const down = await runCli(['wait', '--json', name, '--timeout', '30s'], env);
    expect(down.code).toBe(HOST_UNREACHABLE_EXIT);
    expect(down.stderr).toContain("host 'flaky'");
    expect(down.stderr).toContain('connection lost');

    // A listing still answers for the hosts that do, and says which did not.
    const listed = await runCli(['ls', '--json'], env);
    expect(listed.code).toBe(HOST_UNREACHABLE_EXIT);
    const names = (JSON.parse(listed.stdout) as Array<{ name: string }>).map((e) => e.name);
    expect(names).not.toContain(name);
    expect(listed.stderr).toContain("host 'flaky'");

    // A host that is gone for good cannot prune its own sessions, so rm
    // refuses until told to drop their records.
    expect((await runCli(['host', 'rm', 'flaky'], base)).code).toBe(2);
    const forced = await runCli(['host', 'rm', '--force', 'flaky'], base);
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain(`dropped record ${name}`);
    expect(existsSync(join(localState, 'remote', `${name}.json`))).toBe(false);
  }, 90_000);
});

// Last in the file: a plain prune sweeps every dead session this state root
// knows, so it runs after the scenarios that keep theirs.
describe('a plain prune', () => {
  test('sweeps a dead session on a host and its record, as it sweeps a local one', async () => {
    const host = hostTarget('cwd-r-sweep');
    const name = `r${RUN_ID}sweep`;
    const { env } = await spawnWorker(host, name);
    expect((await runCli(['kill', '--json', name], env)).code).toBe(0);
    expect(existsSync(join(localState, 'remote', `${name}.json`))).toBe(true);

    const pruned = await runCli(['prune', '--json'], env);

    expect(pruned.code).toBe(0);
    expect((stepOf(pruned).json as { removed: string[] }).removed).toContain(name);
    expect(existsSync(join(localState, 'remote', `${name}.json`))).toBe(false);
    const sessionDir = join(host.state, 'sessions', name);
    if (CLOUD === undefined) expect(existsSync(sessionDir)).toBe(false);
    else expect((await onBox(name, ['test', '-e', sessionDir])).code).toBe(1);
  }, 60_000);
});
