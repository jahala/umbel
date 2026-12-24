import {
  AllowedToolsUnsupportedError,
  EnvRefUnresolvedError,
  HOST_UNREACHABLE_EXIT_CODE,
  HostUnreachableError,
  ModelUnknownError,
  ProviderNotSignedInError,
  ProviderUnknownError,
  TurnFailedError,
  UmbelUsageError,
} from '../core/errors.ts';
import { SPAWN_EXIT_CODES } from '../core/spawn-refusals.ts';
import { WAIT_EXIT_CODES } from '../core/wait-reasons.ts';

export function print(text: string): void {
  process.stdout.write(text);
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function note(text: string): void {
  process.stderr.write(`umbel: ${text}\n`);
}

// With --json the error is data too: its class and message on one line, which
// is how another umbel driving this one as a host reads it back.
export function printError(err: unknown, json: boolean): void {
  const message = err instanceof Error ? err.message : String(err);
  const error = err instanceof Error ? err.name : 'Error';
  if (json) process.stderr.write(`${JSON.stringify({ error, message })}\n`);
  else note(message);
}

// What the caller got wrong, and can put right before anything has run.
const USAGE_ERRORS = [
  UmbelUsageError,
  ProviderUnknownError,
  EnvRefUnresolvedError,
  AllowedToolsUnsupportedError,
  ModelUnknownError,
];

// PURE. Anything without a code of its own is a plain failure, 1.
export function errorExitCode(err: unknown): number {
  if (err instanceof TurnFailedError) return WAIT_EXIT_CODES[err.reason];
  if (err instanceof ProviderNotSignedInError) return SPAWN_EXIT_CODES['not-signed-in'];
  if (err instanceof HostUnreachableError) return HOST_UNREACHABLE_EXIT_CODE;
  return USAGE_ERRORS.some((usage) => err instanceof usage) ? 2 : 1;
}
