import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sessionDir } from '../../src/adapters/state/index.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { FIXTURES, trySpawnWorker } from '../support/fakes.ts';
import { hasSession } from '../support/tmux.ts';

const at = bench();
const name = 'worker';

// umbel#110: a spawn that needs a person says so by its exit code. The runner
// contract (jahala/plotplot contracts/runner.md, "A spawn that needs a person
// is blocked, and says so by its exit code") gives the sign-in refusal 126, the
// code and class of the wait reason `input`: a retry meets the same screen.
// Every other spawn failure keeps its code. The umbrella reads the table from
// SPAWN_EXIT_CODES in src/core/spawn-refusals.ts.
describe('umbel spawn exit codes', () => {
  // It was reported spawned, and every wait on it ran to its deadline (umbel#105).
  test('a CLI at its sign-in screen: 126, with the line of the screen, and nothing left behind', async () => {
    const login = join(FIXTURES, 'sign-in/claude-2.1.276-login.txt');
    const { spawned } = await trySpawnWorker(at, { name, fake: { FAKE_CLAUDE_SIGN_IN: login } });
    expect(spawned.code).toBe(126);
    expect(spawned.stderr).toContain('Select login method:');
    expect(await hasSession(name)).toBe(false);
    expect(existsSync(sessionDir(name, at.env))).toBe(false);
  });

  test('a worker that dies at startup: 1', async () => {
    const { spawned } = await trySpawnWorker(at, { fake: { FAKE_CLAUDE_EXIT_AT_START: '3' } });
    expect(spawned.code).toBe(1);
  });

  test.each([
    ['an unknown provider', ['--provider', 'nope'], 'nope'],
    ['--allowed-tools for codex', ['--provider', 'codex', '--allowed-tools', 'Read'], 'codex'],
    ['--allowed-tools for gemini', ['--provider', 'gemini', '--allowed-tools', 'Read'], 'gemini'],
    [
      '--permission-mode for gemini',
      ['--provider', 'gemini', '--permission-mode', 'bypassPermissions'],
      'gemini',
    ],
    // codex has the one mode that asks nobody, and none of claude's others.
    [
      'a --permission-mode codex has not got',
      ['--provider', 'codex', '--permission-mode', 'acceptEdits'],
      'codex',
    ],
  ])('%s: 2, and nothing is made', async (_, flags, named) => {
    const { code, stderr } = await umbelHere(['spawn', name, '--cwd', at.cwd, ...flags], at.env);
    expect(code).toBe(2);
    expect(stderr).toContain(named);
    expect(existsSync(sessionDir(name, at.env))).toBe(false);
  });
});
