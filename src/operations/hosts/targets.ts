import type { Env } from '../../core/env.ts';
import { HostUnreachableError, UmbelUsageError } from '../../core/errors.ts';
import type { ExecHost } from '../../core/host.ts';
import type { Deps } from '../deps.ts';

// Where a session runs. One on a host has a record here, in
// $UMBEL_STATE/remote/<name>.json; any other name is local.

export interface RemoteTarget {
  host: ExecHost;
  // Its name here, and its name on the host.
  name: string;
  session: string;
}

export async function remoteTargetOf(
  name: string,
  env: Env,
  d: Deps,
): Promise<RemoteTarget | undefined> {
  const record = await d.hostState.readRemote(name, env);
  if (record === undefined) return undefined;
  const host = (await d.hostState.readHosts(env)).find((h) => h.name === record.host);
  if (host === undefined) {
    throw new UmbelUsageError(
      `Session ${name} runs on host '${record.host}', which is no longer added. ` +
        `Add it again with umbel host add ${record.host}.`,
    );
  }
  return { host, name, session: record.session };
}

// The sessions this state root has a record of, on the hosts that are still added.
export async function recordedTargets(env: Env, d: Deps): Promise<RemoteTarget[]> {
  const hosts = await d.hostState.readHosts(env);
  return (await d.hostState.listRemote(env)).flatMap(([name, record]) => {
    const host = hosts.find((h) => h.name === record.host);
    return host === undefined ? [] : [{ host, name, session: record.session }];
  });
}

// Asks each host once about all of its sessions, and answers which hosts did not
// answer. One that is down leaves the others' sessions to be dealt with.
export async function onEachHost(
  targets: readonly RemoteTarget[],
  ask: (host: ExecHost, on: readonly RemoteTarget[]) => Promise<void>,
): Promise<HostUnreachableError[]> {
  const unreachable: HostUnreachableError[] = [];
  for (const on of Map.groupBy(targets, (t) => t.host.name).values()) {
    const host = on[0]?.host;
    if (host === undefined) continue;
    try {
      await ask(host, on);
    } catch (err) {
      if (!(err instanceof HostUnreachableError)) throw err;
      unreachable.push(err);
    }
  }
  return unreachable;
}
