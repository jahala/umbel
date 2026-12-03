import { z } from 'zod';
import { errorFromWire, HostUnreachableError, UmbelUsageError } from './errors.ts';

// ---------------------------------------------------------------------------
// Hosts: where a worker runs
// ---------------------------------------------------------------------------
//
// A worker runs on this machine (`local`) or on a host umbel reaches through a
// transport. Each verb on a host is one run of `umbel <verb> ... --json` there.
//
// - `exec`: a command prefix that runs another umbel, such as
//   `env UMBEL_STATE=/tmp/x umbel`, every argument passed as given. A prefix
//   that hands them to a shell (ssh) would split them, and needs a transport
//   of its own.
// - `cloud`: the user's own Cloudflare Worker, paired once. Each worker spawned
//   there gets its own box (one Durable Object and one container) named after
//   its session, and each verb is one request to that box's exec route,
//   carrying the pairing token kept in the Keychain (docs/plans/cloud-host.md).

// The name `local` always means this machine, so no host may take it.
export const LOCAL_HOST = 'local';

// What a caller writes to pick a host: the CLI's --host, the MCP umbel_spawn
// field and the workflow worker field all take this name.
export const HostNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'a host name is lowercase letters, digits and dashes');

const RemoteHostNameSchema = HostNameSchema.refine(
  (n) => n !== LOCAL_HOST,
  `'${LOCAL_HOST}' is this machine`,
);

export const ExecHostSchema = z.object({
  kind: z.literal('exec'),
  name: RemoteHostNameSchema,
  // The command prefix, one argv entry per element. Nothing passes through a
  // shell, so no entry is re-split or expanded.
  command: z.array(z.string().min(1)).min(1),
});

export const CloudHostSchema = z.object({
  kind: z.literal('cloud'),
  name: RemoteHostNameSchema,
  // The Worker's base URL. Every request carries the pairing token, so plain
  // HTTP is refused.
  url: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://'), 'a Worker is reached over https only'),
});

export const RemoteHostSchema = z.discriminatedUnion('kind', [ExecHostSchema, CloudHostSchema]);

export const HostSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }),
  ExecHostSchema,
  CloudHostSchema,
]);

export type Host = z.infer<typeof HostSchema>;
export type ExecHost = z.infer<typeof ExecHostSchema>;
export type CloudHost = z.infer<typeof CloudHostSchema>;
export type RemoteHost = z.infer<typeof RemoteHostSchema>;

// $UMBEL_STATE/hosts.json: the hosts a caller has named.
export const HostsFileSchema = z.object({ hosts: z.array(RemoteHostSchema) });

// $UMBEL_STATE/remote/<session>.json: where a session that runs on a host
// lives. The local sessions/ folder holds local sessions only, so no code that
// walks it ever meets a remote one.
export const RemoteRecordSchema = z.object({
  host: HostNameSchema,
  // The session's name on the host. On a cloud host it names the session's box
  // too: one box per worker.
  session: z.string().min(1),
});

export type RemoteRecord = z.infer<typeof RemoteRecordSchema>;

// PURE. The host a name picks. Omitted or `local` is this machine; any other
// name must be one the caller added, and the refusal lists the ones there are.
export function resolveHost(name: string | undefined, hosts: readonly RemoteHost[]): Host {
  if (name === undefined || name === LOCAL_HOST) return { kind: 'local' };
  const host = hosts.find((h) => h.name === name);
  if (host === undefined) {
    const known = [LOCAL_HOST, ...hosts.map((h) => h.name)].join(', ');
    throw new UmbelUsageError(
      `Unknown host '${name}'. Hosts: ${known}. Add one with umbel host add.`,
    );
  }
  return host;
}

// ---------------------------------------------------------------------------
// What a host answers
// ---------------------------------------------------------------------------

export interface HostAnswer {
  json: unknown;
  exitCode: number;
}

// What one run of umbel on a host printed, however it travelled.
export interface HostRun {
  stdout: string;
  stderr: string;
  code: number;
}

const WireErrorSchema = z.object({ error: z.string(), message: z.string() });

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

// PURE. The answer in what a host printed: the last JSON line on stdout with
// the exit code, or the error the host reported on stderr rebuilt as its own
// class. A run with neither is a host that did not answer.
export function answerOf(hostName: string, run: HostRun): HostAnswer {
  const json = lastJson(run.stdout, () => true);
  if (json !== undefined) return { json, exitCode: run.code };
  const reported = WireErrorSchema.safeParse(
    lastJson(run.stderr, (v) => WireErrorSchema.safeParse(v).success),
  );
  if (reported.success) throw errorFromWire(reported.data.error, reported.data.message);
  const stderr = run.stderr.trim().slice(-STDERR_SHOWN);
  throw new HostUnreachableError(
    hostName,
    `its command exited ${run.code} without an answer${stderr === '' ? '' : `: ${stderr}`}`,
  );
}

// ---------------------------------------------------------------------------
// The cloud box's wire: shared by umbel's transport and the Worker
// ---------------------------------------------------------------------------

// Bumped whenever a route or a body below changes shape. A client refuses a
// Worker that answers another number: the box must run the umbel it expects.
export const CLOUD_CONTRACT = 2;
export const CLOUD_SERVICE = 'umbel-cloud';

export const CloudVersionSchema = z.object({
  service: z.literal(CLOUD_SERVICE),
  contract: z.number().int(),
});

// The secret names the Worker holds (GET /secrets): names only, never values.
export const CloudSecretsSchema = z.object({ names: z.array(z.string()) });
export type CloudSecrets = z.infer<typeof CloudSecretsSchema>;

// One run in the box, as the box's user. `env` holds the worker variables the
// caller passes by name (umbel#93): a request body, never a command line. A
// secret the Worker holds is its placeholder (core/cloud-secrets.ts).
export const CloudExecRequestSchema = z.object({
  argv: z.array(z.string()).min(1),
  env: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().positive(),
});

export const CloudExecAnswerSchema = z.object({
  stdout: z.string(),
  stderr: z.string(),
  code: z.number().int(),
});

export type CloudExecRequest = z.infer<typeof CloudExecRequestSchema>;
export type CloudExecAnswer = z.infer<typeof CloudExecAnswerSchema>;
