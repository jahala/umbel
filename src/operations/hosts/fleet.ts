import type { Env } from '../../core/env.ts';
import type { HostUnreachableError } from '../../core/errors.ts';
import { UmbelUsageError } from '../../core/errors.ts';
import { LOCAL_HOST } from '../../core/host.ts';
import { SessionNameSchema } from '../../core/session.ts';
import { type KillManyOpts, type KillResult, killMany } from '../cleanup/kill.ts';
import { type PruneOpts, type PruneResult, prune } from '../cleanup/prune.ts';
import { type Deps, defaultDeps } from '../deps.ts';
import { checkSelection } from '../select.ts';
import { type StatusEntry, type StatusOpts, status } from '../views/status.ts';
import { call, KillAnswer, PruneAnswer, StatusAnswer } from './call.ts';
import { onEachHost, type RemoteTarget, recordedTargets, remoteTargetOf } from './targets.ts';
import { verbsFor } from './verbs.ts';

// Listings and cleanup across this machine and its hosts. A host that does not
// answer is named beside the result, and costs nobody else's sessions anything.

export type HostedStatusEntry = StatusEntry & { host: string };

export interface Listing {
  entries: HostedStatusEntry[];
  // Their sessions are missing from the entries.
  unreachable: HostUnreachableError[];
}

// Local sessions, then each host's sessions this state root has a record of.
// A session on a host that this caller did not spawn is not listed: no verb
// here could reach it. A named session is answered where it runs, and a host
// that does not answer it is an error.
export async function statusEverywhere(opts: StatusOpts): Promise<Listing> {
  const env = opts.env ?? {};
  const d = { ...defaultDeps, ...opts.deps };
  if (opts.name !== undefined) {
    if (opts.repo !== undefined) {
      throw new UmbelUsageError('status takes a session name or a repository, not both.');
    }
    const verbs = await verbsFor(opts.name, env, opts.deps);
    const entries = (await verbs.status(opts)).map((e) => ({ ...e, host: verbs.host }));
    return { entries, unreachable: [] };
  }
  const entries = (await status(opts)).map((e) => ({ ...e, host: LOCAL_HOST }));
  const listing = [
    'status',
    ...(opts.all === true ? ['--all'] : []),
    ...(opts.repo !== undefined ? [`--repo=${opts.repo}`] : []),
  ];
  const unreachable = await onEachHost(await recordedTargets(env, d), async (host, on) => {
    const nameOf = new Map(on.map((t) => [t.session, t.name]));
    for (const entry of await call<StatusEntry[]>(d, host, listing, StatusAnswer)) {
      const name = nameOf.get(entry.name);
      if (name === undefined) continue;
      entries.push({ ...entry, name: SessionNameSchema.parse(name), host: host.name });
    }
  });
  return { entries, unreachable };
}

// Names split by where they run.
async function locate(
  names: readonly string[],
  env: Env,
  d: Deps,
): Promise<{ local: string[]; remote: RemoteTarget[] }> {
  const local: string[] = [];
  const remote: RemoteTarget[] = [];
  for (const name of names) {
    const target = await remoteTargetOf(name, env, d);
    if (target === undefined) local.push(name);
    else remote.push(target);
  }
  return { local, remote };
}

export interface KillReport {
  results: KillResult[];
  unreachable: HostUnreachableError[];
}

// kill by name reaches every host; a selector picks local sessions only. A
// purge takes the session's record with it, as it takes a local directory. A host
// that does not answer fails its own sessions and no others.
export async function killEverywhere(opts: KillManyOpts): Promise<KillReport> {
  const names = opts.names ?? [];
  if (names.length === 0) return { results: await killMany(opts), unreachable: [] };
  checkSelection('kill', opts);
  const env = opts.env ?? {};
  const d = { ...defaultDeps, ...opts.deps };
  const { local, remote } = await locate(names, env, d);
  const results = new Map<string, KillResult>();
  if (local.length > 0) {
    for (const r of await killMany({ ...opts, names: local })) results.set(r.name, r);
  }
  const flags = [
    ...(opts.purge === true ? ['--purge'] : []),
    ...(opts.dryRun === true ? ['--dry-run'] : []),
  ];
  const unreachable = await onEachHost(remote, async (host, on) => {
    const args = ['kill', ...on.map((t) => t.session), ...flags];
    const answer = await call<KillResult[]>(d, host, args, KillAnswer);
    for (const { name, session } of on) {
      const { outcome, error } = answer.find((a) => a.name === session) ?? {
        outcome: 'failed',
        error: `host '${host.name}' did not report it`,
      };
      results.set(name, { name, outcome, error });
      if (opts.purge === true && opts.dryRun !== true && outcome !== 'failed') {
        await d.hostState.removeRemote(name, env);
      }
    }
  });
  for (const { hostName, message } of unreachable) {
    for (const { name } of remote.filter((t) => t.host.name === hostName)) {
      results.set(name, { name, outcome: 'failed', error: message });
    }
  }
  return {
    results: [...new Set(names)].flatMap((name) => results.get(name) ?? []),
    unreachable,
  };
}

// The sessions of a host that did not answer are left as they were.
export type SweepResult = PruneResult & { unreachable: HostUnreachableError[] };

// prune by name reaches every host. A plain prune sweeps local tombstones and
// the dead sessions this state root spawned on each host, with their records;
// a record whose host no longer knows the session goes too. A selector
// (prefix, repo) picks local sessions only.
export async function pruneEverywhere(opts: PruneOpts): Promise<SweepResult> {
  const names = opts.names ?? [];
  const env = opts.env ?? {};
  const d = { ...defaultDeps, ...opts.deps };
  if (names.length > 0) {
    checkSelection('prune', opts);
    const { local, remote } = await locate(names, env, d);
    const out: PruneResult =
      local.length > 0
        ? await prune({ ...opts, names: local })
        : { removed: [], kept: [], live: [], notFound: [], runs: [], transcripts: [], refused: [] };
    return { ...out, unreachable: await pruneOnHosts(remote, opts, out, 'named', d, env) };
  }
  const out = await prune(opts);
  if (opts.prefix !== undefined || opts.repo !== undefined) return { ...out, unreachable: [] };
  const remote = await recordedTargets(env, d);
  return { ...out, unreachable: await pruneOnHosts(remote, opts, out, 'sweep', d, env) };
}

// Prunes the given sessions on each host, by name, and adds what each host
// reports to `out`. A named prune reports a live or unknown session as asked;
// a sweep passes over a live one, as the local sweep does, and counts the
// record of a session its host no longer knows as removed.
async function pruneOnHosts(
  remote: readonly RemoteTarget[],
  opts: PruneOpts,
  out: PruneResult,
  mode: 'named' | 'sweep',
  d: Deps,
  env: Env,
): Promise<HostUnreachableError[]> {
  const flags = [
    ...(opts.dryRun === true ? ['--dry-run'] : []),
    ...(opts.olderThanMs !== undefined ? [`--older-than=${opts.olderThanMs}ms`] : []),
  ];
  return await onEachHost(remote, async (host, on) => {
    const args = ['prune', ...on.map((t) => t.session), ...flags];
    const answer = await call<PruneResult>(d, host, args, PruneAnswer);
    const nameOf = new Map(on.map((t) => [t.session, t.name]));
    const named = (list: string[]): string[] => list.map((s) => nameOf.get(s) ?? s);
    const removed = named(answer.removed);
    const notFound = named(answer.notFound);
    out.removed.push(...removed);
    out.kept.push(...named(answer.kept));
    if (mode === 'named') {
      out.live.push(...named(answer.live));
      out.notFound.push(...notFound);
    } else {
      out.removed.push(...notFound);
    }
    if (opts.dryRun === true) return;
    for (const name of [...removed, ...notFound]) await d.hostState.removeRemote(name, env);
  });
}
