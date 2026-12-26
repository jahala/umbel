import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { git, gitRepo } from '../../support/git.ts';
import { smokeBench, smokeDescribe } from '../helpers.ts';

// ---------------------------------------------------------------------------
// Codex worktree Stop-hook smoke
//
// Regression: codex inside a LINKED git worktree reads its .codex/ hook config
// from the MAIN repo (an anti-escalation redirect), NOT the worktree itself. So
// umbel's worktree workers never fired Stop and `wait` hung to the timeout. The
// fix writes hooks to the main-repo .codex/ for worktree workers — proven here
// against the real binary: a codex worker in a `git worktree add --detach` dir
// must complete (wait → exit 0), not time out (124).
// ---------------------------------------------------------------------------

smokeDescribe('codex', 'codex Stop hook fires inside a linked git worktree', () => {
  const b = smokeBench();

  test('a codex worker in a detached worktree completes (wait → stop, not timeout)', async () => {
    const wt = join(b.cwd, 'wt');
    await git(await gitRepo(join(b.cwd, 'main')), 'worktree', 'add', '--detach', wt, 'HEAD');

    const spawned = await b.umbel(['spawn', '--provider', 'codex', '--name', 'wt', '--cwd', wt]);
    expect(spawned).toMatchObject({ code: 0 });
    expect(await b.umbel(['send', 'wt', 'Reply with exactly the word: ready'])).toMatchObject({
      code: 0,
    });

    // The crux: the Stop hook must fire from inside the worktree. Before the fix
    // this timed out at exit 124 with an empty events/ dir.
    expect(await b.umbel(['wait', 'wt', '--timeout', '90s'])).toMatchObject({ code: 0 });
  }, 150_000);
});
