import { describe, expect, test } from 'bun:test';
import type { HostAnswer } from '../../src/adapters/host-exec.ts';
import type { ExecHost } from '../../src/core/host.ts';
import { remoteWait } from '../../src/operations/remote.ts';

// ---------------------------------------------------------------------------
// A remote wait runs in rounds, each one a wait on the host. The host here is a
// scripted stand-in for the transport; what is under test is the loop.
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

describe('remoteWait runs in rounds', () => {
  test('every round carries the caller baseline, and a prompt ends the wait', async () => {
    const { calls, hostExec } = scriptedHost([
      { reason: 'timeout' },
      { reason: 'input', inputReason: 'permission', message: 'Allow Bash(ls)?' },
    ]);

    const result = await remoteWait(
      { host: HOST, session: 'w1' },
      { name: 'w1', sinceMtime: 99, timeoutMs: 600_000, deps: { hostExec } as never },
    );

    expect(result).toMatchObject({ stopped: false, reason: 'input', message: 'Allow Bash(ls)?' });
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call).toContain('--since=99');
  });

  // A host reads a relative path from its own directory, which is not the
  // caller's: the wait would watch a file that nothing ever writes.
  test('a relative file is refused before the host is asked', async () => {
    const { calls, hostExec } = scriptedHost([]);
    const wait = remoteWait(
      { host: HOST, session: 'w1' },
      { name: 'w1', condition: { file: 'out.md' }, deps: { hostExec } as never },
    );
    await expect(wait).rejects.toThrow("needs the file's full path there; got 'out.md'");
    expect(calls).toEqual([]);
  });
});
