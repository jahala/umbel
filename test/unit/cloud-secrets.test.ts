import { describe, expect, test } from 'bun:test';
import {
  cloudWorkerEnv,
  looksLikeCredential,
  placeholderFor,
  SWAP_TABLE,
} from '../../src/core/cloud-secrets.ts';
import { UmbelUsageError } from '../../src/core/errors.ts';

// ---------------------------------------------------------------------------
// What a worker on a cloud host is given for each --env name. A name the
// Worker holds as a secret travels as its placeholder, never as its value. A
// name it does not hold travels by value only when it cannot be a credential.
// ---------------------------------------------------------------------------

const WORKER = { name: 'c1', url: 'https://umbel-cloud.example.workers.dev' };

describe('cloudWorkerEnv', () => {
  test('a name the Worker holds becomes its placeholder; the value is never read', () => {
    const env = cloudWorkerEnv(
      { ANTHROPIC_AUTH_TOKEN: { fromEnv: 'ANTHROPIC_AUTH_TOKEN' } },
      new Set(['ANTHROPIC_AUTH_TOKEN']),
      { ANTHROPIC_AUTH_TOKEN: 'sk-real-value' },
      WORKER,
    );
    expect(env).toEqual({ ANTHROPIC_AUTH_TOKEN: placeholderFor('ANTHROPIC_AUTH_TOKEN') });
    expect(JSON.stringify(env)).not.toContain('sk-real-value');
  });

  test('a reference under another name carries the placeholder of the name it reads', () => {
    const env = cloudWorkerEnv(
      { ANTHROPIC_AUTH_TOKEN: { fromEnv: 'DEEPSEEK_API_KEY' } },
      new Set(['DEEPSEEK_API_KEY']),
      {},
      WORKER,
    );
    expect(env).toEqual({ ANTHROPIC_AUTH_TOKEN: placeholderFor('DEEPSEEK_API_KEY') });
  });

  test('a name the Worker does not hold, that cannot be a credential, travels by value', () => {
    const env = cloudWorkerEnv(
      {
        ANTHROPIC_BASE_URL: { fromEnv: 'ANTHROPIC_BASE_URL' },
        ANTHROPIC_MODEL: { fromEnv: 'ANTHROPIC_MODEL' },
        FAKE_UNSET: { fromEnv: 'FAKE_UNSET' },
      },
      new Set(),
      { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_MODEL: 'flash' },
      WORKER,
    );
    // An unset variable is left out; the box's spawn then reports it as a local
    // spawn would.
    expect(env).toEqual({
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_MODEL: 'flash',
    });
  });

  test('a credential the Worker does not hold is refused, saying how to give it to the Worker', () => {
    for (const name of ['OPENAI_API_KEY', 'MY_SERVICE_TOKEN', 'DB_PASSWORD', 'APP_SECRET']) {
      const call = () =>
        cloudWorkerEnv({ [name]: { fromEnv: name } }, new Set(), { [name]: 'value' }, WORKER);
      expect(call).toThrow(UmbelUsageError);
      expect(call).toThrow(`printenv ${name} | wrangler secret put ${name} --name umbel-cloud`);
    }
  });

  test('a credential name under a harmless reference is refused too', () => {
    // The box variable is what the worker sends, so its name counts as much as
    // the name the value is read from.
    const call = () =>
      cloudWorkerEnv(
        { ANTHROPIC_AUTH_TOKEN: { fromEnv: 'DS' } },
        new Set(),
        { DS: 'sk-real' },
        WORKER,
      );
    expect(call).toThrow(UmbelUsageError);
  });

  test('a literal value is refused, as on every host', () => {
    expect(() => cloudWorkerEnv({ K: 'v' }, new Set(), {}, WORKER)).toThrow('--env K');
  });
});

describe('placeholderFor', () => {
  test('writes the name after the prefix the Worker looks for', () => {
    expect(placeholderFor('NAME')).toBe('umbel-secret:NAME');
  });
});

describe('looksLikeCredential', () => {
  test('every name a swap row may carry is a credential', () => {
    for (const row of SWAP_TABLE) {
      for (const name of row.names) expect(looksLikeCredential(name)).toBe(true);
    }
  });

  test('a name holding KEY, TOKEN, SECRET or PASSWORD is a credential; others are not', () => {
    expect(looksLikeCredential('SOME_API_KEY')).toBe(true);
    expect(looksLikeCredential('github_token')).toBe(true);
    expect(looksLikeCredential('ANTHROPIC_BASE_URL')).toBe(false);
    expect(looksLikeCredential('FAKE_CLAUDE_HOOK')).toBe(false);
  });
});

describe('the swap table', () => {
  test('names exact hosts, headers in lower case, and at least one secret per row', () => {
    for (const row of SWAP_TABLE) {
      expect(row.host).toMatch(/^[a-z0-9.-]+\.[a-z]+$/);
      expect(row.header).toBe(row.header.toLowerCase());
      expect(row.names.length).toBeGreaterThan(0);
    }
  });

  test('covers every model provider in API-key mode, DeepSeek, OpenRouter and GitHub', () => {
    const hosts = new Set(SWAP_TABLE.map((r) => r.host));
    for (const host of [
      'api.anthropic.com',
      'api.openai.com',
      'generativelanguage.googleapis.com',
      'api.deepseek.com',
      'openrouter.ai',
      'github.com',
      'api.github.com',
    ]) {
      expect(hosts.has(host)).toBe(true);
    }
  });
});
