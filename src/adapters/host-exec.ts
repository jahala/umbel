import { HostUnreachableError } from '../core/errors.ts';
import { answerOf, type ExecHost, type HostAnswer } from '../core/host.ts';
import { type Executed, execute } from './exec.ts';

// ---------------------------------------------------------------------------
// host-exec: one verb on an exec host
// ---------------------------------------------------------------------------
//
// Runs `<prefix> <verb> ... --json` and returns the JSON the host printed with
// its exit code. Every call is bounded, so a host that stops answering fails
// the call instead of holding the caller (the rule runTmux follows, umbel#98).

export const HOST_CALL_TIMEOUT_MS = 60_000;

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

export async function callHost(
  host: ExecHost,
  args: readonly string[],
  timeoutMs: number = HOST_CALL_TIMEOUT_MS,
): Promise<HostAnswer> {
  let done: Executed;
  try {
    done = await execute([...host.command, ...args, '--json'], { timeoutMs, env: hostEnv() });
  } catch (err) {
    throw new HostUnreachableError(host.name, err instanceof Error ? err.message : String(err));
  }
  return answerOf(host.name, done);
}
