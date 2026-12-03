import { HostUnreachableError, UmbelUsageError } from '../core/errors.ts';
import {
  answerOf,
  CLOUD_CONTRACT,
  CloudExecAnswerSchema,
  type CloudExecRequest,
  type CloudHost,
  CloudSecretsSchema,
  CloudVersionSchema,
  type HostAnswer,
} from '../core/host.ts';
import { execute } from './exec.ts';

// ---------------------------------------------------------------------------
// host-cloud: one verb on a cloud host
// ---------------------------------------------------------------------------
//
// Each verb is one POST of `umbel <verb> ... --json` to a box's exec route on
// the user's own Worker, with the pairing token from the Keychain. One Worker
// serves many boxes, one per worker, so every call names its box. The box runs
// it as its non-root user and answers what it printed; that answer is read as
// an exec host's is (answerOf). Every call is bounded (umbel#98).

export const HOST_CALL_TIMEOUT_MS = 60_000;
// A stopped box starts, and restores its backup, before it runs the verb. The
// plan's cold-start limit is two minutes, so a call may take that much longer.
const START_ALLOWANCE_MS = 120_000;
const VERSION_TIMEOUT_MS = 30_000;
const SECRETS_TIMEOUT_MS = 30_000;
const BODY_SHOWN = 300;

export const KEYCHAIN_SERVICE = 'umbel-cloud';

export interface CloudIo {
  // The pairing token for a host, or undefined when none is stored.
  token(hostName: string): Promise<string | undefined>;
  fetch(input: string, init: RequestInit): Promise<Response>;
}

// The macOS Keychain item `umbel-cloud` / <host name>. The value is read from
// the command's stdout and never printed. The Keychain belongs to the user
// account, not to $HOME: security finds the login keychain through HOME, so a
// caller that moved HOME (a test, a sandboxed tool) would find no token. The
// account's home comes from its passwd entry; Bun's os.userInfo() answers
// $HOME instead.
async function keychainToken(hostName: string): Promise<string | undefined> {
  const account = await execute(['/usr/bin/id', '-P'], { timeoutMs: 10_000 });
  const home = account.stdout.trim().split(':')[8];
  if (account.code !== 0 || home === undefined || home === '') return undefined;
  const found = await execute(
    ['/usr/bin/security', 'find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', hostName, '-w'],
    { timeoutMs: 10_000, env: { HOME: home } },
  );
  const token = found.stdout.trim();
  return found.code === 0 && token !== '' ? token : undefined;
}

export const defaultCloudIo: CloudIo = {
  token: keychainToken,
  fetch: (input, init) => fetch(input, init),
};

async function tokenOf(host: CloudHost, io: CloudIo): Promise<string> {
  const token = await io.token(host.name);
  if (token !== undefined) return token;
  throw new UmbelUsageError(
    `No pairing token for host '${host.name}'. Store the Worker's PAIRING_TOKEN with ` +
      `security add-generic-password -s ${KEYCHAIN_SERVICE} -a ${host.name} -w.`,
  );
}

async function request(
  host: CloudHost,
  path: string,
  init: RequestInit,
  timeoutMs: number,
  io: CloudIo,
): Promise<unknown> {
  const token = await tokenOf(host, io);
  let response: Response;
  try {
    response = await io.fetch(new URL(path, host.url).toString(), {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new HostUnreachableError(host.name, err instanceof Error ? err.message : String(err));
  }
  const text = await response.text();
  if (!response.ok) {
    throw new HostUnreachableError(
      host.name,
      `the Worker answered ${response.status}: ${text.trim().slice(0, BODY_SHOWN)}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HostUnreachableError(
      host.name,
      `the Worker answered something that is not JSON: ${text.slice(0, BODY_SHOWN)}`,
    );
  }
}

// `env` is what the box's run gets beside its own variables: the worker
// variables a spawn passes by name, already decided (core/cloud-secrets.ts).
// Nothing else of the caller's environment leaves this machine.
export async function callHost(
  host: CloudHost,
  box: string,
  args: readonly string[],
  timeoutMs: number = HOST_CALL_TIMEOUT_MS,
  env: Readonly<Record<string, string>> = {},
  io: CloudIo = defaultCloudIo,
): Promise<HostAnswer> {
  const body: CloudExecRequest = { argv: ['umbel', ...args, '--json'], env: { ...env }, timeoutMs };
  const answer = await request(
    host,
    `/box/${box}/exec`,
    { method: 'POST', body: JSON.stringify(body) },
    timeoutMs + START_ALLOWANCE_MS,
    io,
  );
  const run = CloudExecAnswerSchema.safeParse(answer);
  if (!run.success) {
    throw new HostUnreachableError(
      host.name,
      `the Worker answered something that is not a run: ${JSON.stringify(answer).slice(0, BODY_SHOWN)}`,
    );
  }
  return answerOf(host.name, run.data);
}

// The names of the secrets the Worker holds. A worker variable of one of these
// names travels as its placeholder.
export async function secretNames(
  host: CloudHost,
  io: CloudIo = defaultCloudIo,
): Promise<Set<string>> {
  const answer = CloudSecretsSchema.safeParse(
    await request(host, '/secrets', { method: 'GET' }, SECRETS_TIMEOUT_MS, io),
  );
  if (!answer.success) {
    throw new HostUnreachableError(host.name, 'the Worker answered /secrets with something else');
  }
  return new Set(answer.data.names);
}

// The Worker's contract must be this umbel's, so a box is never driven by an
// umbel that expects other routes. Checked when the host is added.
export async function checkContract(host: CloudHost, io: CloudIo = defaultCloudIo): Promise<void> {
  const answer = CloudVersionSchema.safeParse(
    await request(host, '/version', { method: 'GET' }, VERSION_TIMEOUT_MS, io),
  );
  if (!answer.success) {
    throw new UmbelUsageError(`${host.url} is not an umbel cloud Worker.`);
  }
  if (answer.data.contract !== CLOUD_CONTRACT) {
    throw new UmbelUsageError(
      `The Worker at ${host.url} speaks cloud contract ${answer.data.contract}; this umbel ` +
        `speaks ${CLOUD_CONTRACT}. Deploy the Worker from this umbel.`,
    );
  }
}
