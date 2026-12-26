import { z } from 'zod';
import { errorFromWire, HostUnreachableError } from '../core/errors.ts';
import type { ExecHost } from '../core/host.ts';
import { type Executed, execute, NoAnswerError } from './exec.ts';

// ---------------------------------------------------------------------------
// host-exec: one verb on an exec host
// ---------------------------------------------------------------------------
//
// Runs `<prefix> <verb> ... --json` and returns the JSON the host printed with
// its exit code. Every call is bounded, so a host that stops answering fails
// the call instead of holding the caller (the rule runTmux follows, umbel#98).
// A prompt travels as `input`, the command's stdin: an argument is open to every
// process on the host, and Linux takes no more than 128 KB of it.

export const HOST_CALL_TIMEOUT_MS = 60_000;

export interface HostAnswer {
  json: unknown;
  exitCode: number;
}

const WireErrorSchema = z.object({ error: z.string(), message: z.string() });

// The host command inherits this process's environment, which is how `--env
// NAME` reaches a host on this machine: by name, never on a command line
// (umbel#93). The state root is left out, so a host command that names none
// never lands on the caller's own.
function hostEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'UMBEL_STATE') out[key] = value;
  }
  return out;
}

function lastJson(text: string, accept: (value: unknown) => boolean): unknown {
  const lines = text.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const value: unknown = JSON.parse(line);
      if (accept(value)) return value;
    } catch {
      // Not a JSON line.
    }
  }
  return undefined;
}

const STDERR_SHOWN = 400;

export async function callHost(
  host: ExecHost,
  args: readonly string[],
  opts: { timeoutMs?: number; input?: string; signal?: AbortSignal } = {},
): Promise<HostAnswer> {
  const { timeoutMs = HOST_CALL_TIMEOUT_MS, input, signal } = opts;
  let done: Executed;
  try {
    done = await execute([...host.command, ...args, '--json'], {
      timeoutMs,
      input,
      signal,
      env: hostEnv(),
    });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new HostUnreachableError(host.name, why, err instanceof NoAnswerError);
  }
  const json = lastJson(done.stdout, () => true);
  if (json !== undefined) return { json, exitCode: done.code };
  const reported = WireErrorSchema.safeParse(
    lastJson(done.stderr, (v) => WireErrorSchema.safeParse(v).success),
  );
  if (reported.success) throw errorFromWire(reported.data.error, reported.data.message);
  const stderr = done.stderr.trim().slice(-STDERR_SHOWN);
  throw new HostUnreachableError(
    host.name,
    `its command exited ${done.code} without an answer${stderr === '' ? '' : `: ${stderr}`}`,
  );
}
