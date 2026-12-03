import { describe, expect, it } from 'vitest';
import { outboundRequest, PLACEHOLDER, type SwapRule } from './outbound.ts';

const RULES: readonly SwapRule[] = [
  {
    host: 'api.deepseek.com',
    header: 'authorization',
    placeholder: PLACEHOLDER,
    secret: 'DEEPSEEK_API_KEY',
  },
  {
    host: 'api.deepseek.com',
    header: 'x-api-key',
    placeholder: PLACEHOLDER,
    secret: 'DEEPSEEK_API_KEY',
  },
];
const SECRETS = { DEEPSEEK_API_KEY: 'real-key' };

const from = (url: string, headers: Record<string, string> = {}): Request =>
  new Request(url, { method: 'POST', headers, body: '{}' });

describe('the outbound swap table', () => {
  it('replaces the placeholder in the header a rule names with the Worker secret', () => {
    const out = outboundRequest(
      from('https://api.deepseek.com/anthropic/v1/messages', {
        authorization: `Bearer ${PLACEHOLDER}`,
      }),
      SECRETS,
      RULES,
    );
    expect(out).toBeInstanceOf(Request);
    expect((out as Request).headers.get('authorization')).toBe('Bearer real-key');
  });

  it('swaps an x-api-key placeholder too', () => {
    const out = outboundRequest(
      from('https://api.deepseek.com/anthropic/v1/messages', { 'x-api-key': PLACEHOLDER }),
      SECRETS,
      RULES,
    ) as Request;
    expect(out.headers.get('x-api-key')).toBe('real-key');
  });

  it('leaves a header that does not hold the placeholder untouched', () => {
    const out = outboundRequest(
      from('https://api.deepseek.com/anthropic/v1/messages', {
        authorization: 'Bearer the-box-own-key',
      }),
      SECRETS,
      RULES,
    ) as Request;
    expect(out.headers.get('authorization')).toBe('Bearer the-box-own-key');
  });

  it('refuses a host no rule names, and one that only looks like it', async () => {
    for (const url of ['https://example.com/', 'https://api.deepseek.com.evil.test/']) {
      const out = outboundRequest(
        from(url, { authorization: `Bearer ${PLACEHOLDER}` }),
        SECRETS,
        RULES,
      );
      expect(out).toBeInstanceOf(Response);
      expect((out as Response).status).toBe(403);
      expect(await (out as Response).text()).toContain(new URL(url).hostname);
    }
  });

  it('refuses plain HTTP to an allowed host, so a secret never travels in clear', () => {
    const out = outboundRequest(
      from('http://api.deepseek.com/anthropic/v1/messages', {
        authorization: `Bearer ${PLACEHOLDER}`,
      }),
      SECRETS,
      RULES,
    );
    expect((out as Response).status).toBe(403);
  });

  it('answers 503 without sending anything when the secret is missing', async () => {
    const out = outboundRequest(
      from('https://api.deepseek.com/anthropic/v1/messages', {
        authorization: `Bearer ${PLACEHOLDER}`,
      }),
      {},
      RULES,
    ) as Response;
    expect(out.status).toBe(503);
    expect(await out.text()).toContain('DEEPSEEK_API_KEY');
  });
});
