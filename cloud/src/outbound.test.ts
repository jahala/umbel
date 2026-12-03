import { describe, expect, it } from 'vitest';
import { placeholderFor, type SwapRow } from '../../src/core/cloud-secrets.ts';
import { heldSecretNames, outboundRequest } from './outbound.ts';

const ROWS: readonly SwapRow[] = [
  {
    host: 'api.deepseek.com',
    header: 'authorization',
    format: 'bearer',
    names: ['DEEPSEEK_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  },
  { host: 'api.deepseek.com', header: 'x-api-key', format: 'raw', names: ['DEEPSEEK_API_KEY'] },
  { host: 'api.openai.com', header: 'authorization', format: 'bearer', names: ['OPENAI_API_KEY'] },
  { host: 'github.com', header: 'authorization', format: 'basic', names: ['GH_TOKEN'] },
  { host: 'api.github.com', header: 'authorization', format: 'token', names: ['GH_TOKEN'] },
];
const SECRETS = {
  DEEPSEEK_API_KEY: 'ds-real',
  ANTHROPIC_AUTH_TOKEN: 'at-real',
  OPENAI_API_KEY: 'oa-real',
  GH_TOKEN: 'gh-real',
};

const from = (url: string, headers: Record<string, string> = {}): Request =>
  new Request(url, { method: 'POST', headers, body: '{}' });

const refused = async (out: Request | Response, status = 403): Promise<string> => {
  expect(out).toBeInstanceOf(Response);
  expect((out as Response).status).toBe(status);
  return await (out as Response).text();
};

describe('the outbound swap, bound to hosts', () => {
  it('writes the secret into the header a row names, the way the row writes it', () => {
    const out = outboundRequest(
      from('https://api.deepseek.com/anthropic/v1/messages', {
        authorization: `Bearer ${placeholderFor('ANTHROPIC_AUTH_TOKEN')}`,
      }),
      SECRETS,
      ROWS,
    );
    expect(out).toBeInstanceOf(Request);
    expect((out as Request).headers.get('authorization')).toBe('Bearer at-real');
  });

  it('swaps a raw header, a gh token header and a git basic password', () => {
    const raw = outboundRequest(
      from('https://api.deepseek.com/v1/models', {
        'x-api-key': placeholderFor('DEEPSEEK_API_KEY'),
      }),
      SECRETS,
      ROWS,
    ) as Request;
    expect(raw.headers.get('x-api-key')).toBe('ds-real');

    const gh = outboundRequest(
      from('https://api.github.com/user', { authorization: `token ${placeholderFor('GH_TOKEN')}` }),
      SECRETS,
      ROWS,
    ) as Request;
    expect(gh.headers.get('authorization')).toBe('token gh-real');

    const git = outboundRequest(
      from('https://github.com/o/r.git/info/refs', {
        authorization: `Basic ${btoa(`x-access-token:${placeholderFor('GH_TOKEN')}`)}`,
      }),
      SECRETS,
      ROWS,
    ) as Request;
    expect(git.headers.get('authorization')).toBe(`Basic ${btoa('x-access-token:gh-real')}`);
  });

  it('refuses a placeholder for an allowed name sent to an allowed host whose rows do not carry it', async () => {
    // OPENAI_API_KEY may go to api.openai.com only; DeepSeek must never see it.
    const out = outboundRequest(
      from('https://api.deepseek.com/v1/chat/completions', {
        authorization: `Bearer ${placeholderFor('OPENAI_API_KEY')}`,
      }),
      SECRETS,
      ROWS,
    );
    const text = await refused(out);
    expect(text).toContain('OPENAI_API_KEY');
    expect(text).toContain('api.deepseek.com');
    expect(text).not.toContain('oa-real');
  });

  it('refuses a placeholder in a header its row does not name, or written another way', async () => {
    // ANTHROPIC_AUTH_TOKEN may reach DeepSeek as a bearer token, not as x-api-key.
    await refused(
      outboundRequest(
        from('https://api.deepseek.com/anthropic/v1/messages', {
          'x-api-key': placeholderFor('ANTHROPIC_AUTH_TOKEN'),
        }),
        SECRETS,
        ROWS,
      ),
    );
    await refused(
      outboundRequest(
        from('https://api.deepseek.com/v1/models', {
          'x-custom': placeholderFor('DEEPSEEK_API_KEY'),
        }),
        SECRETS,
        ROWS,
      ),
    );
    await refused(
      outboundRequest(
        from('https://api.deepseek.com/v1/models', {
          authorization: `Bearer x ${placeholderFor('DEEPSEEK_API_KEY')}`,
        }),
        SECRETS,
        ROWS,
      ),
    );
  });

  it('refuses a placeholder in the URL, where nothing is swapped', async () => {
    await refused(
      outboundRequest(
        from(`https://api.deepseek.com/v1/models?key=${placeholderFor('DEEPSEEK_API_KEY')}`),
        SECRETS,
        ROWS,
      ),
    );
  });

  it('leaves a header that holds no placeholder untouched', () => {
    const out = outboundRequest(
      from('https://api.deepseek.com/v1/models', { authorization: 'Bearer the-box-own-key' }),
      SECRETS,
      ROWS,
    ) as Request;
    expect(out.headers.get('authorization')).toBe('Bearer the-box-own-key');
  });

  it('refuses a host no row names, and one that only looks like it', async () => {
    for (const url of ['https://example.com/', 'https://api.deepseek.com.evil.test/']) {
      const out = outboundRequest(
        from(url, { authorization: `Bearer ${placeholderFor('DEEPSEEK_API_KEY')}` }),
        SECRETS,
        ROWS,
      );
      expect(await refused(out)).toContain(new URL(url).hostname);
    }
  });

  it('refuses plain HTTP to an allowed host, so a secret never travels in clear', async () => {
    await refused(
      outboundRequest(
        from('http://api.deepseek.com/v1/models', {
          authorization: `Bearer ${placeholderFor('DEEPSEEK_API_KEY')}`,
        }),
        SECRETS,
        ROWS,
      ),
    );
  });

  it('answers 503 without sending anything when the Worker lacks the secret', async () => {
    const out = outboundRequest(
      from('https://api.deepseek.com/v1/models', {
        authorization: `Bearer ${placeholderFor('DEEPSEEK_API_KEY')}`,
      }),
      {},
      ROWS,
    );
    expect(await refused(out, 503)).toContain('DEEPSEEK_API_KEY');
  });
});

describe('heldSecretNames', () => {
  it('names the secrets the table can carry that the Worker holds, and nothing else', () => {
    expect(
      heldSecretNames(
        { PAIRING_TOKEN: 'p', DEEPSEEK_API_KEY: 'd', GH_TOKEN: '', OPENAI_API_KEY: 'o', X: 'x' },
        ROWS,
      ),
    ).toEqual(['DEEPSEEK_API_KEY', 'OPENAI_API_KEY']);
  });
});
