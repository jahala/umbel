import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { CLOUD_CONTRACT } from '../../src/core/host.ts';

const BASE = 'https://cloud.test';
const AUTH = { authorization: 'Bearer test-pairing-token' };

const call = (
  method: string,
  path: string,
  headers: Record<string, string> = AUTH,
  body?: unknown,
): Promise<Response> =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: { ...headers, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe("the Worker's front door", () => {
  it('refuses every route without the pairing token, before any box is touched', async () => {
    for (const [method, path] of [
      ['GET', '/version'],
      ['GET', '/secrets'],
      ['POST', '/box/w1/start'],
      ['POST', '/box/w1/exec'],
      ['POST', '/box/w1/stop'],
      ['POST', '/box/w1/destroy'],
      ['GET', '/box/w1/state'],
    ] as const) {
      expect((await call(method, path, {})).status).toBe(401);
      expect((await call(method, path, { authorization: 'Bearer wrong' })).status).toBe(401);
    }
  });

  it('answers its service name and contract number', async () => {
    const response = await call('GET', '/version');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ service: 'umbel-cloud', contract: CLOUD_CONTRACT });
  });

  it('answers the names of the secrets it holds, and never a value', async () => {
    const response = await call('GET', '/secrets');
    expect(response.status).toBe(200);
    const text = await response.text();
    // The test Worker holds DEEPSEEK_API_KEY and GH_TOKEN (vitest.config.ts), and
    // a binding no swap row carries, which is not a secret a box can use.
    expect(JSON.parse(text)).toEqual({ names: ['DEEPSEEK_API_KEY', 'GH_TOKEN'] });
    for (const value of ['real-key', 'gh-real', 'not-a-swap-secret', 'test-pairing-token']) {
      expect(text).not.toContain(value);
    }
    expect((await call('POST', '/secrets')).status).toBe(405);
  });

  it('refuses an unknown route, a bad box name, a wrong method and a bad body', async () => {
    expect((await call('GET', '/nope')).status).toBe(404);
    expect((await call('POST', '/box/Bad_Name/start')).status).toBe(400);
    expect((await call('GET', '/box/w1/exec')).status).toBe(405);
    expect((await call('POST', '/box/w1/exec', AUTH, { argv: [] })).status).toBe(400);
  });

  it('answers a long route at once and its result when it is done, so the edge never cuts it', async () => {
    // The edge drops a request whose answer has not begun after about 60 s, and a
    // wait round or a cold start can take that long. The answer's status and
    // headers go out at once; a failure arrives as the body.
    const response = await call('POST', '/box/w1/exec', AUTH, {
      argv: ['umbel', 'status'],
      timeoutMs: 1000,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ error: 'This box has no container configured' });
  });

  it("reads a box's state without starting it", async () => {
    const response = await call('GET', '/box/w1/state');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ running: false, alarmAt: null, backups: [] });
  });
});
