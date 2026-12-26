import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { umbel } from '../support/cli.ts';
import { FIXTURES, trySpawnWorker } from '../support/fakes.ts';

const at = bench();

// umbel#110: a spawn that needs a person says so by its exit code. The runner
// contract (jahala/plotplot contracts/runner.md, "A spawn that needs a person
// is blocked, and says so by its exit code") gives the sign-in refusal 126, the
// code and class of the wait reason `input`: a retry meets the same screen.
// Every other spawn failure keeps its code. The umbrella reads the table from
// SPAWN_EXIT_CODES in src/faces/cli.ts.
describe('umbel spawn exit codes', () => {
  test('a spawn refused at the sign-in screen exits 126', async () => {
    const login = join(FIXTURES, 'sign-in/claude-2.1.276-login.txt');
    const { spawned } = await trySpawnWorker(at, { fake: { FAKE_CLAUDE_SIGN_IN: login } });
    expect(spawned.code).toBe(126);
  });

  test('an unknown provider still exits 2', async () => {
    const { code } = await umbel(['spawn', '--provider', 'nope', '--cwd', at.cwd], at.env);
    expect(code).toBe(2);
  });

  test('a worker that dies at startup still exits 1', async () => {
    const { spawned } = await trySpawnWorker(at, { fake: { FAKE_CLAUDE_EXIT_AT_START: '3' } });
    expect(spawned.code).toBe(1);
  });
});
