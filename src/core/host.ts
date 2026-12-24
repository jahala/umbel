import { z } from 'zod';
import { UmbelUsageError } from './errors.ts';

// ---------------------------------------------------------------------------
// Hosts: where a worker runs
// ---------------------------------------------------------------------------
//
// A worker runs on this machine (`local`) or on a host umbel reaches through a
// transport. The first transport is `exec`: a command prefix that runs another
// umbel, such as `env UMBEL_STATE=/tmp/x umbel`. Each verb on a host is one run
// of `<prefix> <verb> ... --json`, every argument passed as given; a prefix that
// hands them to a shell (ssh) would split them, and needs a transport of its
// own. A later transport (a cloud sandbox) is one more variant of this union.

// The name `local` always means this machine, so no host may take it.
export const LOCAL_HOST = 'local';

// What a caller writes to pick a host: the CLI's --host, the MCP umbel_spawn
// field and the workflow worker field all take this name.
export const HostNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'a host name is lowercase letters, digits and dashes');

export const ExecHostSchema = z.object({
  kind: z.literal('exec'),
  name: HostNameSchema.refine((n) => n !== LOCAL_HOST, `'${LOCAL_HOST}' is this machine`),
  // The command prefix, one argv entry per element. Nothing passes through a
  // shell, so no entry is re-split or expanded.
  command: z.array(z.string().min(1)).min(1),
});

export const HostSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }),
  ExecHostSchema,
]);

export type Host = z.infer<typeof HostSchema>;
export type ExecHost = z.infer<typeof ExecHostSchema>;

// $UMBEL_STATE/hosts.json: the hosts a caller has named.
export const HostsFileSchema = z.object({ hosts: z.array(ExecHostSchema) });

// $UMBEL_STATE/remote/<session>.json: where a session that runs on a host
// lives. The local sessions/ folder holds local sessions only, so no code that
// walks it ever meets a remote one.
export const RemoteRecordSchema = z.object({
  host: HostNameSchema,
  // The session's name on the host.
  session: z.string().min(1),
});

export type RemoteRecord = z.infer<typeof RemoteRecordSchema>;

// PURE. The host a name picks. Omitted or `local` is this machine; any other
// name must be one the caller added, and the refusal lists the ones there are.
export function resolveHost(name: string | undefined, hosts: readonly ExecHost[]): Host {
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
