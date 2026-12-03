import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Env } from './env.ts';

// ---------------------------------------------------------------------------
// Outbound: every HTTP and HTTPS request the box makes
// ---------------------------------------------------------------------------
//
// The box holds placeholders, never a credential. Each swap rule names a host,
// a header, the placeholder and the Worker secret that replaces it. A header is
// swapped only when it holds the placeholder, so a request carrying the box's
// own credential passes untouched; a later credential mode (a subscription
// token) is one more row, with no change here. Every host no rule names is
// refused.

// What a box's worker environment carries in place of a key.
export const PLACEHOLDER = 'umbel-cloud-placeholder';

export type SecretName = 'DEEPSEEK_API_KEY';
export type Secrets = Partial<Record<SecretName, string>>;

export interface SwapRule {
  // The exact hostname; never a suffix.
  host: string;
  // Lowercase header name.
  header: string;
  placeholder: string;
  secret: SecretName;
}

export const SWAP_RULES: readonly SwapRule[] = [
  // Claude Code sends ANTHROPIC_AUTH_TOKEN as a bearer token and
  // ANTHROPIC_API_KEY as x-api-key; DeepSeek's Anthropic API takes either.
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

function sentence(message: string, status: number): Response {
  return new Response(`${message}\n`, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

// PURE. The request to send on, or the answer the box gets instead.
export function outboundRequest(
  request: Request,
  secrets: Secrets,
  rules: readonly SwapRule[] = SWAP_RULES,
): Request | Response {
  const url = new URL(request.url);
  const own = rules.filter((rule) => rule.host === url.hostname);
  if (own.length === 0) return sentence(`${url.hostname} is not reachable from this box`, 403);
  if (url.protocol !== 'https:') {
    return sentence(`${url.hostname} is reachable over HTTPS only`, 403);
  }
  const headers = new Headers(request.headers);
  for (const rule of own) {
    const value = headers.get(rule.header);
    if (value === null || !value.includes(rule.placeholder)) continue;
    const secret = secrets[rule.secret];
    if (secret === undefined || secret === '') {
      return sentence(`The Worker has no ${rule.secret} secret.`, 503);
    }
    headers.set(rule.header, value.replaceAll(rule.placeholder, secret));
  }
  // A redirect goes back to the box, so its next hop passes this check too.
  return new Request(request, { headers, redirect: 'manual' });
}

export class Outbound extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const prepared = outboundRequest(request, this.env);
    if (prepared instanceof Response) {
      const url = new URL(request.url);
      console.log(`outbound refused: ${url.protocol}//${url.hostname}${url.pathname}`);
      return prepared;
    }
    return await fetch(prepared);
  }
}
