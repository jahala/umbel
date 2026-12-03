import { describe, expect, test } from 'bun:test';
import type { HostAnswer } from '../../src/adapters/host-exec.ts';
import type { ExecHost } from '../../src/core/host.ts';
import { remoteWait } from '../../src/operations/remote.ts';

// ---------------------------------------------------------------------------
// A remote wait runs in rounds. A prompt that lands between two rounds is older
// than a fresh round's own baseline, so each round after the first must pass on
// the baseline the last round ended with. The host here is a scripted stand-in
// for the transport; what is under test is the loop's own bookkeeping.
// ---------------------------------------------------------------------------

const HOST: ExecHost = { kind: 'exec', name: 't', command: ['umbel'] };

function scriptedHost(answers: unknown[]) {
  const calls: string[][] = [];
  const hostExec = {
    callHost: async (_host: ExecHost, args: readonly string[]): Promise<HostAnswer> => {
      calls.push([...args]);
      const json = answers.shift();
      if (json === undefined) throw new Error('the script ran out of answers');
      return { json, exitCode: 0 };
    },
  };
  return { calls, hostExec };
}

describe('remoteWait carries the prompt baseline between rounds', () => {
  test('the second round passes the baseline the first round ended with', async () => {
    const { calls, hostExec } = scriptedHost([
      { reason: 'timeout', notificationSince: 1234.5 },
      { reason: 'input', inputReason: 'permission', message: 'Allow Bash(ls)?' },
    ]);

    const result = await remoteWait(
      { host: HOST, session: 'w1' },
      { name: 'w1', sinceMtime: 99, defaultTimeoutMs: 600_000, deps: { hostExec } as never },
    );

    expect(result.reason).toBe('input');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.some((a) => a.startsWith('--notified-since'))).toBe(false);
    expect(calls[1]).toContain('--notified-since=1234.5');
    expect(calls[1]).toContain('--since=99');
  });

  test('a caller baseline reaches the first round', async () => {
    const { calls, hostExec } = scriptedHost([{ reason: 'stop' }]);

    await remoteWait(
      { host: HOST, session: 'w1' },
      {
        name: 'w1',
        sinceMtime: 99,
        notificationSince: 777,
        defaultTimeoutMs: 600_000,
        deps: { hostExec } as never,
      },
    );

    expect(calls[0]).toContain('--notified-since=777');
  });
});
