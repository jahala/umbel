import { describe, expect, test } from 'bun:test';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { type FakeWorker, spawnWorker } from '../support/fakes.ts';
import { until } from '../support/until.ts';

// umbel#106: a worker can end its turn with a command it started still running.
// `wait` at stop and `status --json` both report it, so a caller does not take a
// stop for a quiet worktree. The fake starts the command through `<shell> -c`,
// as Claude Code's Bash tool does, and leaves it running past the stop hook.

const at = bench();

interface RunningCommand {
  pid: number;
  command: string;
}

async function listedCommands(w: FakeWorker): Promise<RunningCommand[]> {
  const result = await umbel(['status', w.name, '--json'], w.env);
  expect(result.code).toBe(0);
  const parsed = JSON.parse(result.stdout) as Array<{ runningCommands: RunningCommand[] }>;
  return parsed[0]?.runningCommands ?? [];
}

describe('a stopped worker that left a command running', () => {
  test('wait at stop and status report it; both report none after it ends', async () => {
    const w = await spawnWorker(at, { fake: { FAKE_CLAUDE_BACKGROUND_CMD: 'sleep 30' } });
    const stopped = await turn(w.name, 'start it', w.env);
    expect(stopped.code).toBe(0);
    const payload = JSON.parse(stopped.stdout) as {
      reason: string;
      runningCommands?: RunningCommand[];
    };
    expect(payload.reason).toBe('stop');
    expect(payload.runningCommands).toHaveLength(1);
    expect(payload.runningCommands?.[0]?.command).toBe('sleep');

    // The same answer from a separate `status` process, which reads the pane's
    // live process tree rather than anything the wait kept.
    const listed = await listedCommands(w);
    expect(listed).toHaveLength(1);
    const pid = listed[0]?.pid;
    expect(pid).toBeNumber();

    // End the command rather than waiting out its sleep, then poll the status
    // until the pane is quiet. The event is the command's exit, not a delay.
    process.kill(pid as number, 'SIGTERM');
    await until('the pane is quiet', async () => (await listedCommands(w)).length === 0);
    expect(await listedCommands(w)).toEqual([]);
  });

  test('a worker that left nothing running reports an empty list', async () => {
    const w = await spawnWorker(at);
    const stopped = await turn(w.name, 'hello', w.env);
    expect(stopped.code).toBe(0);
    const payload = JSON.parse(stopped.stdout) as { runningCommands?: RunningCommand[] };
    expect(payload.runningCommands).toEqual([]);
    expect(await listedCommands(w)).toEqual([]);
  });
});
