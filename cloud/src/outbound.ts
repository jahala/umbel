import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  placeholderFor,
  SECRET_PREFIX,
  SWAP_TABLE,
  type SwapFormat,
  type SwapRow,
} from '../../src/core/cloud-secrets.ts';
import type { Env } from './env.ts';

// ---------------------------------------------------------------------------
// Outbound: every HTTP and HTTPS request the box makes
// ---------------------------------------------------------------------------
//
// The box holds placeholders (`umbel-secret:<NAME>`), never a credential. The
// swap table (src/core/cloud-secrets.ts) is a list of rows: host, header, how
// the value is written, and the secret names the row may carry. A placeholder
// is replaced only on a host whose row allows its name, only in that row's
// header and only written that row's way; a placeholder anywhere else is
// refused, so a key never reaches a host it does not belong to. A header with
// no placeholder passes untouched. Every host no row names is refused.

export type Secrets = Readonly<Record<string, unknown>>;

const PLACEHOLDER_NAME = new RegExp(`${SECRET_PREFIX}([A-Za-z_][A-Za-z0-9_]*)`);
const BASIC = /^Basic ([A-Za-z0-9+/=]+)$/;

function sentence(message: string, status: number): Response {
  return new Response(`${message}\n`, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

function decodedBasic(value: string): string | undefined {
  const match = BASIC.exec(value);
  if (match?.[1] === undefined) return undefined;
  try {
    return atob(match[1]);
  } catch {
    // Not base64, so it cannot carry a placeholder a row could swap: the header
    // goes on as the box wrote it, holding nothing of the Worker's.
    return undefined;
  }
}

// The secret name a header holds a placeholder for, wherever it stands, or
// undefined when it holds none. A basic header is read decoded.
function placeholderIn(value: string): string | undefined {
  return PLACEHOLDER_NAME.exec(value)?.[1] ?? PLACEHOLDER_NAME.exec(decodedBasic(value) ?? '')?.[1];
}

const SCHEMES: Readonly<Record<'bearer' | 'token', string>> = {
  bearer: 'Bearer ',
  token: 'token ',
};

// The header with `secret` written in, when the header is the placeholder for
// `name` written exactly the format's way; otherwise undefined.
function written(format: SwapFormat, value: string, name: string, secret: string) {
  const placeholder = placeholderFor(name);
  if (format === 'raw') return value === placeholder ? secret : undefined;
  if (format === 'basic') {
    const decoded = decodedBasic(value);
    const colon = decoded?.indexOf(':') ?? -1;
    if (decoded === undefined || colon < 0 || decoded.slice(colon + 1) !== placeholder) {
      return undefined;
    }
    return `Basic ${btoa(`${decoded.slice(0, colon)}:${secret}`)}`;
  }
  const scheme = SCHEMES[format];
  return value.toLowerCase() === `${scheme}${placeholder}`.toLowerCase()
    ? `${scheme}${secret}`
    : undefined;
}

// PURE. The request to send on, or the answer the box gets instead.
export function outboundRequest(
  request: Request,
  secrets: Secrets,
  rows: readonly SwapRow[] = SWAP_TABLE,
): Request | Response {
  const url = new URL(request.url);
  const own = rows.filter((row) => row.host === url.hostname);
  if (own.length === 0) return sentence(`${url.hostname} is not reachable from this box`, 403);
  if (url.protocol !== 'https:') {
    return sentence(`${url.hostname} is reachable over HTTPS only`, 403);
  }
  if (url.href.includes(SECRET_PREFIX)) {
    return sentence(`A secret travels in a header only, never in a URL to ${url.hostname}`, 403);
  }
  const headers = new Headers(request.headers);
  for (const [header, value] of request.headers) {
    const name = placeholderIn(value);
    if (name === undefined) continue;
    const row = own.find(
      (r) =>
        r.header === header &&
        r.names.includes(name) &&
        written(r.format, value, name, '') !== undefined,
    );
    if (row === undefined) {
      return sentence(
        `${name} may not be sent to ${url.hostname} in ${header} written this way. ` +
          'The swap table says where each secret may go (src/core/cloud-secrets.ts).',
        403,
      );
    }
    const secret = secrets[name];
    const swapped =
      typeof secret === 'string' && secret !== ''
        ? written(row.format, value, name, secret)
        : undefined;
    if (swapped === undefined) return sentence(`The Worker has no ${name} secret.`, 503);
    headers.set(header, swapped);
  }
  // A redirect goes back to the box, so its next hop passes this check too.
  return new Request(request, { headers, redirect: 'manual' });
}

// PURE. The secrets the Worker holds that some row can carry, sorted: what
// GET /secrets answers. Names only; the pairing token is never among them.
export function heldSecretNames(secrets: Secrets, rows: readonly SwapRow[] = SWAP_TABLE): string[] {
  const names = new Set(rows.flatMap((row) => row.names));
  return [...names]
    .filter((name) => {
      const value = secrets[name];
      return typeof value === 'string' && value !== '';
    })
    .sort();
}

export class Outbound extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const prepared = outboundRequest(request, this.env as unknown as Secrets);
    if (prepared instanceof Response) {
      const url = new URL(request.url);
      console.log(`outbound refused: ${url.protocol}//${url.hostname}${url.pathname}`);
      return prepared;
    }
    return await fetch(prepared);
  }
}
