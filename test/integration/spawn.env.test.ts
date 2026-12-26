import { describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execute } from '../../src/adapters/exec.ts';
import * as tmuxAdapter from '../../src/adapters/tmux.ts';
import { socketFor } from '../../src/adapters/tmux.ts';
import { EnvRefUnresolvedError } from '../../src/core/errors.ts';
import { envExports } from '../../src/core/worker-env.ts';
import { type SpawnOpts, spawn } from '../../src/operations/spawn/spawn.ts';
import { bench } from '../support/bench.ts';
import { CLAUDE_BOX } from '../support/claude-screen.ts';
import { withEnv } from '../support/cli.ts';
import { fakeOpts, linesOf, spawnFake } from '../support/fakes.ts';
import { until } from '../support/until.ts';

// The environment spawn hands a worker.
//
// A worker inherits only what any CLI needs to run as its user and the
// variables its own provider reads (umbel#93), plus whatever the caller passes
// explicitly. The shell-init vars that break tmux send-keys never travel.
//
// We inject a fake tmux whose newSession captures the environment handover that
// WOULD reach the session's wrapper and parse it; no real tmux session is
// created.

const at = bench();

// The handover is envExports' output: `export K='v'` per variable, each '
// inside a value written as '\''.
const EXPORT = /export ([A-Za-z_][A-Za-z0-9_]*)='((?:[^']|'\\'')*)'\n/y;

function parseHandover(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  let parsed = 0;
  EXPORT.lastIndex = 0;
  for (let m = EXPORT.exec(content); m !== null; m = EXPORT.exec(content)) {
    out[m[1] as string] = (m[2] as string).replaceAll("'\\''", "'");
    parsed = EXPORT.lastIndex;
  }
  expect(parsed).toBe(content.length);
  return out;
}

// What claude and codex each show once they can be typed at.
const READY_SCREENS = `${CLAUDE_BOX}\nmodel: gpt-5.5\n› Ask Codex to do anything`;

// What a spawn hands its worker when umbel's own environment also holds `inherited`.
async function workerEnv(
  opts: Partial<SpawnOpts> = {},
  inherited: Record<string, string | undefined> = {},
): Promise<Record<string, string>> {
  let handed: Record<string, string> = {};
  let launched = false;
  const fakeTmux = {
    ...tmuxAdapter,
    newSession: async (o: { envBuffer: { content: string } }) => {
      handed = parseHandover(o.envBuffer.content);
      launched = true;
    },
    // No real session is created here, so these stand in for one that is up:
    // spawn waits for the CLI's ready screen and then looks for the worker.
    paneState: async () => ({ exists: launched, dead: false }),
    capturePane: async () => READY_SCREENS,
  };
  await withEnv(inherited, () =>
    spawn(fakeOpts(at, { ...opts, deps: { tmux: fakeTmux as never } })),
  );
  return handed;
}

describe('spawn — worker env passthrough', () => {
  // Guard: the two vars the common case relies on must keep flowing.
  test('PATH and HOME still reach the worker', async () => {
    const handed = await workerEnv();
    expect(handed.PATH).toBeDefined();
    expect(handed.HOME).toBeDefined();
  });

  test('withholds an exported variable no worker needs', async () => {
    const handed = await workerEnv({}, { UMBEL_ENVTEST_WITHHELD: 'withheld-value' });
    expect(handed.UMBEL_ENVTEST_WITHHELD).toBeUndefined();
  });

  test('forwards an explicit per-worker env override', async () => {
    const value = "explicit 'quoted' value";
    const handed = await workerEnv({ workerEnv: { UMBEL_ENVTEST_OVERRIDE: value } });
    expect(handed.UMBEL_ENVTEST_OVERRIDE).toBe(value);
  });

  // Guard: the vars that break tmux send-keys must never reach the worker.
  test('does NOT leak tmux-breaking shell-init vars (regression guard)', async () => {
    const handed = await workerEnv(
      {},
      { PROMPT_COMMAND: 'echo SHOULD_NOT_LEAK', BASH_ENV: '/tmp/should-not-leak.sh' },
    );
    expect(handed.PROMPT_COMMAND).toBeUndefined();
    expect(handed.BASH_ENV).toBeUndefined();
    expect(handed.SHELL).toBeUndefined();
  });
});

describe('spawn — claude env reconciliation', () => {
  // An inherited ANTHROPIC_API_KEY shadows a custom ANTHROPIC_AUTH_TOKEN and
  // triggers Claude Code's wedging "Detected a custom API key… use this key?"
  // prompt. When a custom AUTH_TOKEN is set, umbel must drop the conflicting
  // inherited API key (mutually-exclusive credentials).
  test('drops an inherited ANTHROPIC_API_KEY when a custom AUTH_TOKEN is set', async () => {
    const handed = await workerEnv(
      {
        workerEnv: {
          ANTHROPIC_AUTH_TOKEN: 'bearer-custom',
          ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        },
      },
      { ANTHROPIC_API_KEY: 'sk-inherited-should-be-dropped' },
    );
    expect(handed.ANTHROPIC_AUTH_TOKEN).toBe('bearer-custom');
    expect(handed.ANTHROPIC_API_KEY).toBeUndefined();
  });

  // Guard: a worker that legitimately uses an API key (no AUTH_TOKEN) keeps it.
  // The shell running the suite may export a token.
  test('keeps an inherited ANTHROPIC_API_KEY when no AUTH_TOKEN is set', async () => {
    const handed = await workerEnv(
      {},
      { ANTHROPIC_API_KEY: 'sk-legit-keep', ANTHROPIC_AUTH_TOKEN: undefined },
    );
    expect(handed.ANTHROPIC_API_KEY).toBe('sk-legit-keep');
  });
});

describe('spawn — env-by-reference ({fromEnv})', () => {
  // A {fromEnv} ref resolves from the umbel server's env into the worker, so
  // callers pass a reference and the value stays out of the host's tool-call
  // transcript.
  test('resolves a {fromEnv} reference into the worker env', async () => {
    const handed = await workerEnv(
      { workerEnv: { ANTHROPIC_AUTH_TOKEN: { fromEnv: 'UMBEL_ENVTEST_SOURCE' } } },
      { UMBEL_ENVTEST_SOURCE: 'resolved-secret-value' },
    );
    expect(handed.ANTHROPIC_AUTH_TOKEN).toBe('resolved-secret-value');
  });

  // An unresolved reference must fail loudly (typed error), not silently hand
  // the worker a stringified object.
  test('throws EnvRefUnresolvedError when a {fromEnv} source var is unset', async () => {
    const unset = { ANTHROPIC_AUTH_TOKEN: { fromEnv: 'UMBEL_ENVTEST_DEFINITELY_UNSET' } };
    await expect(workerEnv({ workerEnv: unset })).rejects.toThrow(EnvRefUnresolvedError);
  });
});

describe('spawn — reserved provider launch env', () => {
  // codex's CODEX_HOME is umbel-controlled: a project .codex/hooks.json is ignored
  // in linked worktrees, so the Stop hook only fires in umbel's isolated
  // <stateDir>/codex-home. The provider launch env must therefore win even over an
  // explicit --env and the operational env, or a worktree worker hangs forever.
  test('codex CODEX_HOME (provider launch env) overrides workerEnv and operational env', async () => {
    const handed = await workerEnv({
      provider: 'codex',
      env: { CODEX_HOME: '/operational/override' },
      workerEnv: { CODEX_HOME: '/explicit/override' },
    });
    expect(handed.CODEX_HOME).toBe(join(at.state, 'codex-home'));
  });
});

// ---------------------------------------------------------------------------
// umbel#93: no secret on any argv umbel creates, and only what a worker needs
// travels at all.
//
// spawn used to hand the whole environment to tmux as `new-session -e K=V`, so
// every value sat on the tmux client's argv, and on the server's for its whole
// life, since the server is forked from that client. A provider key leaked this
// way. These tests plant canaries and look for them everywhere.
// ---------------------------------------------------------------------------

const name = 'worker';

const printed = async (argv: string[]): Promise<string> => (await execute(argv)).stdout;

// Every process's command line, as the process table shows it to anyone.
const allArgv = (): Promise<string> => printed(['ps', '-axww', '-o', 'args=']);

const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');

// What the worker received, from the fixture's probe: NAME=<sha256> or NAME=-.
// Read by hash so the value never lands in a file of its own.
async function probed(names: string[], spawn: (fake: Record<string, string>) => Promise<unknown>) {
  const probe = join(at.root, 'probe');
  await spawn({
    FAKE_CLAUDE_ENV_PROBE: probe,
    FAKE_CLAUDE_ENV_PROBE_NAMES: names.join(' '),
  });
  return Object.fromEntries((await linesOf(probe)).map((line) => line.split('=')));
}

describe('worker environment (umbel#93)', () => {
  test('a withheld canary goes nowhere, and a passed one reaches only the worker', async () => {
    const secret = (label: string): string => `${label}-${randomBytes(12).toString('hex')}`;
    const [withheld, passed] = [secret('withheld'), secret('passed')];
    const leaks = (text: string): boolean => text.includes(withheld) || text.includes(passed);

    // Sample every command line from before the spawn until after it, so the
    // short-lived tmux client that used to carry `-e K=V` cannot slip past.
    const seen: string[] = [];
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        seen.push(await allArgv());
        await Bun.sleep(25);
      }
    })();

    const worker = await withEnv({ UMBEL_CANARY_WITHHELD: withheld }, () =>
      probed(['UMBEL_CANARY_PASSED', 'UMBEL_CANARY_WITHHELD'], (env) =>
        spawnFake(at, { name, env, workerEnv: { UMBEL_CANARY_PASSED: passed } }),
      ),
    );
    const during = seen.length;
    await until('a sample taken with the worker up', () => seen.length > during + 1);
    sampling = false;
    await sampler;
    expect(leaks(seen.join('\n'))).toBe(false);

    // tmux reports its own environments: the server's global one, which every
    // pane starts from, and the session's, which `-e` used to fill.
    const socket = ['-L', socketFor(at.env)];
    const serverEnv = await printed(['tmux', ...socket, 'show-environment', '-g']);
    const sessionEnv = await printed([
      'tmux',
      ...socket,
      'show-environment',
      '-t',
      `umbel-${name}`,
    ]);
    expect(serverEnv.includes('PATH=')).toBe(true); // the listing is real, not empty
    expect([serverEnv, sessionEnv].map(leaks)).toEqual([false, false]);

    expect(worker).toEqual({ UMBEL_CANARY_PASSED: sha256(passed), UMBEL_CANARY_WITHHELD: '-' });

    const leaking: string[] = [];
    for (const entry of await readdir(at.root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      if (leaks(await readFile(file, 'utf8'))) leaking.push(file);
    }
    expect(leaking).toEqual([]);
  });

  // The launch wrapper runs in the environment it hands over, and set a variable of
  // its own over the worker's.
  test('a variable reaches the worker whatever its name', async () => {
    const names = ['buffer', 'child', 'trapped', 'name', 'status', 'signal', 'events'];
    const workerEnv = Object.fromEntries(names.map((n) => [n, `my ${n}`]));
    const worker = await probed(names, (env) => spawnFake(at, { name, env, workerEnv }));
    expect(worker).toEqual(Object.fromEntries(names.map((n) => [n, sha256(`my ${n}`)])));
  });

  test('the exports carry any value bash can hold, byte for byte', async () => {
    const values = {
      QUOTE: "it's a 'quoted' value",
      DOLLAR: 'costs $5 and `$(rm -rf /)` stays inert',
      NEWLINE: 'line one\nline two',
      BACKSLASH: 'C:\\path\\to\\file',
      UNICODE: 'ä ö ü 漢字 ✓',
      EMPTY: '',
    };
    const file = join(at.root, 'env');
    await writeFile(file, envExports(values), { mode: 0o600 });

    const names = Object.keys(values);
    const out = await printed([
      'bash',
      '-c',
      `. "$1"; for n in ${names.join(' ')}; do printf '%s\\0' "\${!n}"; done`,
      'bash',
      file,
    ]);
    expect(out.split('\0').slice(0, names.length)).toEqual(Object.values(values));
  });
});
