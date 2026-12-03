import { describe, expect, test } from 'bun:test';
import { HostUnreachableError, SessionNotFoundError } from '../../src/core/errors.ts';
import { answerOf, CloudHostSchema, HostsFileSchema } from '../../src/core/host.ts';

// ---------------------------------------------------------------------------
// What a host printed, read the same way whichever transport carried it: the
// exec host's command, or the cloud box's exec route.
// ---------------------------------------------------------------------------

describe('answerOf reads what a host printed', () => {
  test('the last JSON line on stdout is the answer, with its exit code', () => {
    const answer = answerOf('t', {
      stdout: 'warming up\n{"a":1}\n{"reason":"stop"}\n',
      stderr: '',
      code: 0,
    });
    expect(answer).toEqual({ json: { reason: 'stop' }, exitCode: 0 });
  });

  test('a wire error on stderr is rebuilt as the same class', () => {
    const run = () =>
      answerOf('t', {
        stdout: '',
        stderr: 'noise\n{"error":"SessionNotFoundError","message":"Session x not found"}\n',
        code: 1,
      });
    expect(run).toThrow(SessionNotFoundError);
    expect(run).toThrow('Session x not found');
  });

  test('neither is the host failing to answer, with the end of its stderr', () => {
    const run = () => answerOf('t', { stdout: '', stderr: 'umbel: not found\n', code: 127 });
    expect(run).toThrow(HostUnreachableError);
    expect(run).toThrow(
      "host 't' did not answer: its command exited 127 without an answer: umbel: not found",
    );
  });
});

describe('a cloud host', () => {
  const cloud = {
    kind: 'cloud',
    name: 'box1',
    url: 'https://umbel-spike.example.workers.dev',
    box: 'w1',
  };

  test('is a host beside exec hosts in hosts.json', () => {
    const parsed = HostsFileSchema.parse({
      hosts: [cloud, { kind: 'exec', name: 't', command: ['umbel'] }],
    });
    expect(parsed.hosts.map((h) => h.kind)).toEqual(['cloud', 'exec']);
  });

  test('reaches its Worker over HTTPS only, since every call carries the pairing token', () => {
    expect(CloudHostSchema.safeParse(cloud).success).toBe(true);
    expect(CloudHostSchema.safeParse({ ...cloud, url: 'http://x.workers.dev' }).success).toBe(
      false,
    );
  });

  test('cannot be called local, and names its box as a host names itself', () => {
    expect(CloudHostSchema.safeParse({ ...cloud, name: 'local' }).success).toBe(false);
    expect(CloudHostSchema.safeParse({ ...cloud, box: 'Box One' }).success).toBe(false);
  });
});
