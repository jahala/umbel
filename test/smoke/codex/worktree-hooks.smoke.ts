import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bench, smokeDescribe } from '../helpers.ts';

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

async function git(args: string[]): Promise<void> {
  const proc = Bun.spawn(['git', '-c', 'user.email=umbel@test', '-c', 'user.name=umbel', ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(' ')} failed (${code}): ${stderr}`);
}

smokeDescribe('codex', 'codex Stop hook fires inside a linked git worktree', () => {
  const b = bench();

  test('a codex worker in a detached worktree completes (wait → stop, not timeout)', async () => {
    const main = join(b.cwd, 'main');
    const wt = join(b.cwd, 'wt');
    await git(['init', main]);
    await git(['-C', main, 'commit', '--allow-empty', '-m', 'init']);
    await git(['-C', main, 'worktree', 'add', '--detach', wt, 'HEAD']);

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
