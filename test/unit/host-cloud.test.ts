import { describe, expect, test } from 'bun:test';
import {
  type CloudIo,
  callHost,
  checkContract,
  secretNames,
} from '../../src/adapters/host-cloud.ts';
import { placeholderFor } from '../../src/core/cloud-secrets.ts';
import { HostUnreachableError, UmbelUsageError } from '../../src/core/errors.ts';
import { CLOUD_CONTRACT, CloudExecRequestSchema, type CloudHost } from '../../src/core/host.ts';

// ---------------------------------------------------------------------------
// The cloud transport: one verb is one request to the box's exec route. The
// network is a parameter here; what is under test is the request the transport
// builds and how it reads each kind of answer. The live run against a deployed
// Worker is docs/research/cloud-spike-2026-12.md.
// ---------------------------------------------------------------------------

const HOST: CloudHost = {
  kind: 'cloud',
  name: 'c1',
  url: 'https://umbel-spike.example.workers.dev',
};

interface Seen {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
}

function io(answer: () => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const value: CloudIo = {
    token: async () => 'tok-123',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      seen.push({
        url: request.url,
        method: request.method,
        authorization: request.headers.get('authorization'),
        body: request.method === 'POST' ? await request.json() : undefined,
      });
      return await answer();
    },
  };
  return { seen, io: value };
}

describe('callHost on a cloud host', () => {
  test('posts the verb as an argv to the named box, with the token and the given variables', async () => {
    const { seen, io: cloud } = io(() =>
      Response.json({ stdout: '{"name":"w"}\n', stderr: '', code: 0 }),
    );

    const answer = await callHost(
      HOST,
      'w1',
      ['spawn', '--env=FAKE_A', '--env=ANTHROPIC_AUTH_TOKEN'],
      5000,
      { FAKE_A: 'one', ANTHROPIC_AUTH_TOKEN: placeholderFor('ANTHROPIC_AUTH_TOKEN') },
      cloud,
    );

    expect(answer).toEqual({ json: { name: 'w' }, exitCode: 0 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('https://umbel-spike.example.workers.dev/box/w1/exec');
    expect(seen[0]?.authorization).toBe('Bearer tok-123');
    const body = CloudExecRequestSchema.parse(seen[0]?.body);
    expect(body.argv).toEqual([
      'umbel',
      'spawn',
      '--env=FAKE_A',
      '--env=ANTHROPIC_AUTH_TOKEN',
      '--json',
    ]);
    expect(body.env).toEqual({
      FAKE_A: 'one',
      ANTHROPIC_AUTH_TOKEN: placeholderFor('ANTHROPIC_AUTH_TOKEN'),
    });
    expect(body.timeoutMs).toBe(5000);
  });

  test("an error the box's umbel reported comes back as its own class", async () => {
    const { io: cloud } = io(() =>
      Response.json({
        stdout: '',
        stderr: '{"error":"UmbelUsageError","message":"bad flag"}\n',
        code: 2,
      }),
    );
    await expect(callHost(HOST, 'w1', ['send'], 5000, {}, cloud)).rejects.toThrow(UmbelUsageError);
  });

  test('a Worker that refuses the request is a host that did not answer, with its status', async () => {
    const { io: cloud } = io(() => new Response('Unauthorized', { status: 401 }));
    const call = callHost(HOST, 'w1', ['status'], 5000, {}, cloud);
    await expect(call).rejects.toThrow(HostUnreachableError);
    await expect(callHost(HOST, 'w1', ['status'], 5000, {}, cloud)).rejects.toThrow(
      'the Worker answered 401: Unauthorized',
    );
  });

  test('a network failure is a host that did not answer', async () => {
    const { io: cloud } = io(() => {
      throw new TypeError('fetch failed');
    });
    await expect(callHost(HOST, 'w1', ['status'], 5000, {}, cloud)).rejects.toThrow(
      "host 'c1' did not answer: fetch failed",
    );
  });

  test('a Worker that answers something else is a host that did not answer', async () => {
    const { io: cloud } = io(() => Response.json({ hello: 'world' }));
    await expect(callHost(HOST, 'w1', ['status'], 5000, {}, cloud)).rejects.toThrow(
      HostUnreachableError,
    );
  });

  test('no pairing token in the Keychain is a usage error that says how to pair', async () => {
    const { io: cloud } = io(() => Response.json({}));
    const none: CloudIo = { ...cloud, token: async () => undefined };
    await expect(callHost(HOST, 'w1', ['status'], 5000, {}, none)).rejects.toThrow(
      'security add-generic-password -s umbel-cloud -a c1',
    );
  });
});

describe('secretNames', () => {
  test('asks the Worker which secrets it holds, with the token, and answers the names', async () => {
    const { seen, io: cloud } = io(() =>
      Response.json({ names: ['ANTHROPIC_AUTH_TOKEN', 'GH_TOKEN'] }),
    );
    expect(await secretNames(HOST, cloud)).toEqual(new Set(['ANTHROPIC_AUTH_TOKEN', 'GH_TOKEN']));
    expect(seen[0]?.url).toBe('https://umbel-spike.example.workers.dev/secrets');
    expect(seen[0]?.method).toBe('GET');
    expect(seen[0]?.authorization).toBe('Bearer tok-123');
  });

  test('a Worker that answers something else is a host that did not answer', async () => {
    const { io: cloud } = io(() => Response.json({ secrets: { A: 'value' } }));
    await expect(secretNames(HOST, cloud)).rejects.toThrow(HostUnreachableError);
  });
});

describe('checkContract', () => {
  test('accepts a Worker on this umbel’s contract', async () => {
    const { seen, io: cloud } = io(() =>
      Response.json({ service: 'umbel-cloud', contract: CLOUD_CONTRACT }),
    );
    await checkContract(HOST, cloud);
    expect(seen[0]?.url).toBe('https://umbel-spike.example.workers.dev/version');
    expect(seen[0]?.authorization).toBe('Bearer tok-123');
  });

  test('refuses a Worker on another contract, so an old box is never driven by mistake', async () => {
    const { io: cloud } = io(() =>
      Response.json({ service: 'umbel-cloud', contract: CLOUD_CONTRACT + 1 }),
    );
    await expect(checkContract(HOST, cloud)).rejects.toThrow(UmbelUsageError);
  });
});
