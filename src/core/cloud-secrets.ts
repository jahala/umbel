import { UmbelUsageError } from './errors.ts';
import type { EnvValue } from './types.ts';

// ---------------------------------------------------------------------------
// Secrets on a cloud host: they travel by name, never by value
// ---------------------------------------------------------------------------
//
// The user's Worker holds each credential as a Worker secret. A worker in a box
// is given the placeholder `umbel-secret:<NAME>` in its place, and the Worker's
// outbound handler (cloud/src/outbound.ts) writes the real value into a request
// only where a row of the swap table below allows it: that host, that header,
// written that way, and that name. Shared by the client, which decides what a
// spawn sends, and the Worker, which swaps.

export const SECRET_PREFIX = 'umbel-secret:';

export function placeholderFor(name: string): string {
  return `${SECRET_PREFIX}${name}`;
}

// How a header carries the credential, and so how the placeholder must stand
// in it. A header that holds a placeholder any other way is refused.
//   raw     the header is the placeholder
//   bearer  `Bearer <placeholder>`
//   token   `token <placeholder>`, as gh writes it
//   basic   `Basic <base64 of user:placeholder>`, as git writes a password
export type SwapFormat = 'raw' | 'bearer' | 'token' | 'basic';

export interface SwapRow {
  // The exact hostname; never a suffix.
  host: string;
  // Lower case.
  header: string;
  format: SwapFormat;
  // The secrets this row may carry.
  names: readonly string[];
}

const GITHUB_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;

// A host no row names is not reachable from a box. Each row's source:
// - Anthropic. Claude Code sends ANTHROPIC_API_KEY as x-api-key and
//   ANTHROPIC_AUTH_TOKEN as a bearer token; opencode's anthropic provider
//   sends ANTHROPIC_API_KEY as x-api-key.
// - OpenAI. codex and opencode's openai provider send OPENAI_API_KEY as a
//   bearer token.
// - Google. The Gemini API takes x-goog-api-key: the gemini CLI's
//   GEMINI_API_KEY, opencode's GOOGLE_GENERATIVE_AI_API_KEY.
// - DeepSeek and OpenRouter. Their own keys as bearer tokens (opencode), and
//   Claude Code on their Anthropic endpoints with the recipe's
//   ANTHROPIC_AUTH_TOKEN (docs/cli-reference.md, Custom model endpoints), or
//   ANTHROPIC_API_KEY as x-api-key on DeepSeek's.
// - GitHub. git over HTTPS sends a password as basic auth; gh sends
//   `token <GH_TOKEN>` to the API and its upload host.
// Seen on the installed binaries, each pointed at a local listener with a
// placeholder key (2026-12-03): Claude Code 2.1.335 (x-api-key, Bearer), codex
// 0.154.0 (Bearer), git 2.53.0 (basic, user x-access-token). gh 2.94.0 by the
// `token %s` its binary holds. The Gemini and opencode rows follow their SDKs'
// documented headers; neither was run.
export const SWAP_TABLE: readonly SwapRow[] = [
  { host: 'api.anthropic.com', header: 'x-api-key', format: 'raw', names: ['ANTHROPIC_API_KEY'] },
  {
    host: 'api.anthropic.com',
    header: 'authorization',
    format: 'bearer',
    names: ['ANTHROPIC_AUTH_TOKEN'],
  },
  { host: 'api.openai.com', header: 'authorization', format: 'bearer', names: ['OPENAI_API_KEY'] },
  {
    host: 'generativelanguage.googleapis.com',
    header: 'x-goog-api-key',
    format: 'raw',
    names: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  },
  {
    host: 'api.deepseek.com',
    header: 'authorization',
    format: 'bearer',
    names: ['DEEPSEEK_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  },
  {
    host: 'api.deepseek.com',
    header: 'x-api-key',
    format: 'raw',
    names: ['DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY'],
  },
  {
    host: 'openrouter.ai',
    header: 'authorization',
    format: 'bearer',
    names: ['OPENROUTER_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  },
  { host: 'github.com', header: 'authorization', format: 'basic', names: GITHUB_NAMES },
  { host: 'api.github.com', header: 'authorization', format: 'token', names: GITHUB_NAMES },
  { host: 'api.github.com', header: 'authorization', format: 'bearer', names: GITHUB_NAMES },
  { host: 'uploads.github.com', header: 'authorization', format: 'token', names: GITHUB_NAMES },
  { host: 'uploads.github.com', header: 'authorization', format: 'bearer', names: GITHUB_NAMES },
];

// Every secret name some row may carry, sorted: the names a Worker can hold.
export const SWAP_NAMES: readonly string[] = [
  ...new Set(SWAP_TABLE.flatMap((row) => row.names)),
].sort();

const CREDENTIAL_WORDS = /KEY|TOKEN|SECRET|PASSWORD/;

// PURE. A name whose value may be a credential: one a swap row carries, or one
// that says it is.
export function looksLikeCredential(name: string): boolean {
  return SWAP_NAMES.includes(name) || CREDENTIAL_WORDS.test(name.toUpperCase());
}

export interface CloudWorker {
  // The host's name, for the message.
  name: string;
  // The Worker's URL. On workers.dev its first label is the Worker's name.
  url: string;
}

function workerNameOf(url: string): string {
  const host = new URL(url).hostname;
  return host.endsWith('.workers.dev') ? (host.split('.')[0] ?? 'WORKER') : 'WORKER';
}

// PURE. The variables a spawn on a cloud host sends into the box, from the
// --env names the caller gave, the secret names the Worker holds and the
// caller's own environment. Each travels in the request body, and the box's
// umbel reads it by its own name (umbel#93). A reference whose source the
// Worker holds becomes that source's placeholder, under the box variable's
// name. Anything else travels by value only when neither name can be a
// credential; a credential is refused with the step that gives it to the
// Worker. A literal is refused as on every host: it was on a command line.
export function cloudWorkerEnv(
  workerEnv: Readonly<Record<string, EnvValue>>,
  held: ReadonlySet<string>,
  source: Readonly<Record<string, string | undefined>>,
  worker: CloudWorker,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(workerEnv)) {
    if (typeof value === 'string') {
      throw new UmbelUsageError(
        `--env ${key}=… cannot travel to host '${worker.name}' without putting its value on a ` +
          `command line. Export ${key} and pass --env ${key}.`,
      );
    }
    const from = value.fromEnv;
    if (held.has(from)) {
      out[key] = placeholderFor(from);
      continue;
    }
    if (looksLikeCredential(from) || looksLikeCredential(key)) {
      throw new UmbelUsageError(
        `${from} may be a credential, and the Worker behind host '${worker.name}' holds no ` +
          `secret of that name, so its value is not sent. Give it to the Worker: ` +
          `printenv ${from} | wrangler secret put ${from} --name ${workerNameOf(worker.url)}`,
      );
    }
    const resolved = source[from];
    if (resolved !== undefined) out[key] = resolved;
  }
  return out;
}
