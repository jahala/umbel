import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import * as tmuxAdapter from '../../src/adapters/tmux.ts';
import { EnvRefUnresolvedError } from '../../src/core/errors.ts';
import { type SpawnOpts, spawn } from '../../src/operations/spawn/spawn.ts';
import { bench } from '../support/bench.ts';
import { CLAUDE_BOX } from '../support/claude-screen.ts';
import { withEnv } from '../support/cli.ts';
import { fakeOpts } from '../support/fakes.ts';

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
