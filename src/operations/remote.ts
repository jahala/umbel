import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { Env } from '../core/env.ts';
import { HostUnreachableError, SessionNotFoundError, UmbelUsageError } from '../core/errors.ts';
import { type ExecHost, type Host, LOCAL_HOST } from '../core/host.ts';
import { generateSessionName } from '../core/id.ts';
import { NEEDS_INPUT_REASONS } from '../core/notification.ts';
import type { ActionManifest } from '../core/providers/types.ts';
import { wantsAnswer } from '../core/turn.ts';
import { type EnvValue, SessionNameSchema, SessionSchema } from '../core/types.ts';
import type { WaitCondition } from '../core/wait.ts';
import { isMet, WAIT_REASONS } from '../core/wait-reasons.ts';
import { type ActionsOpts, actions, actionsManifest, describeActions } from './actions.ts';
import { type CaptureOpts, type CaptureResult, capture } from './capture.ts';
import type { Deps } from './deps.ts';
import { defaultDeps } from './deps.ts';
import { type DiffOpts, diff } from './diff.ts';
import { KILL_OUTCOMES, type KillManyOpts, type KillResult, killMany } from './kill.ts';
import { type LogsOpts, logs } from './logs.ts';
import { type PruneOpts, type PruneResult, prune } from './prune.ts';
import { type ReadOpts, type ReadResult, read } from './read.ts';
import { checkSelection } from './select.ts';
import { type SendOpts, type SendResult, send } from './send.ts';
import { type SpawnOpts, type SpawnResult, spawn } from './spawn.ts';
import { type StatusEntry, type StatusOpts, status, WORKER_STATES } from './status.ts';
import { DEFAULT_WAIT_TIMEOUT_MS, type WaitOpts, waitFor } from './wait.ts';
import type { WaitResult } from './wait-result.ts';

// ---------------------------------------------------------------------------
// remote — umbel's verbs on another host
// ---------------------------------------------------------------------------
//
// Each verb here has the signature and result of its local operation, and runs
// as one `<prefix> <verb> ... --json` on the host. A face picks local or remote
// by the session's record ($UMBEL_STATE/remote/<name>.json), so a caller drives
// a worker on a host exactly as a local one.

export interface RemoteTarget {
  host: ExecHost;
  // The session's name on the host.
  session: string;
}

// A spawn waits for the worker's CLI to be ready on the host, which includes
// the startup dialogs and a model check, so it gets longer than other verbs.
const SPAWN_CALL_TIMEOUT_MS = 180_000;
// The longest one wait round runs on the host before the caller's loop asks
// again. A dropped round then costs at most this much.
const WAIT_ROUND_MS = 50_000;
// Room past a round's own deadline for the host's wait to settle and answer:
// its deadline grace, the handback settle window and the command's start-up.
const WAIT_ROUND_SLACK_MS = 15_000;
// The idle net measures stillness within one wait, so a round must outlast the
// idle timeout or it can never settle idle.
const IDLE_ROUND_MARGIN_MS = 10_000;
// Rounds the host may drop in a row before the wait reports it unreachable.
const MAX_DROPPED_ROUNDS = 2;
const DROPPED_ROUND_PAUSE_MS = 1000;
// A deadline closer than this is not worth another round.
const MIN_ROUND_MS = 1000;

// ---------------------------------------------------------------------------
// The answers a host gives. Each schema proves the JSON is umbel's; the type is
// the local operation's, since both ends run the same umbel.
// ---------------------------------------------------------------------------

const SpawnAnswer = z.object({ session: SessionSchema });
const SendAnswer = z.object({ sinceMtime: z.number() });
const WaitAnswer = z.object({
  reason: z.enum(WAIT_REASONS),
  inputReason: z.enum(NEEDS_INPUT_REASONS).optional(),
  message: z.string().optional(),
  exitCode: z.number().optional(),
  paneSnapshot: z.string().optional(),
  runningCommands: z.array(z.object({ pid: z.number(), command: z.string() })).optional(),
  usage: z.object({}).passthrough().optional(),
});
const ReadAnswer = z.object({ text: z.string(), usage: z.object({}).passthrough().optional() });
const TextAnswer = z.object({ text: z.string() });
const CaptureAnswer = z.object({ text: z.string(), source: z.enum(['pane', 'dead']) });
const ManifestAnswer = z.object({
  toolsUsed: z.record(z.string(), z.number()),
  filesRead: z.array(z.string()),
  filesEdited: z.array(z.string()),
  filesWritten: z.array(z.string()),
  bashCommands: z.array(z.string()),
  errors: z.array(z.string()),
  finalMessage: z.string(),
  turnCount: z.number(),
});
const StatusAnswer = z.array(
  z
    .object({
      name: z.string(),
      alive: z.boolean(),
      state: z.enum(WORKER_STATES),
      cwd: z.string(),
      needsInput: z.boolean().optional(),
      needsInputReason: z.enum(NEEDS_INPUT_REASONS).optional(),
      runningCommands: z.array(z.unknown()).optional(),
    })
    .passthrough(),
);
const KillAnswer = z.array(
  z.object({
    name: z.string(),
    outcome: z.enum(KILL_OUTCOMES),
    error: z.string().optional(),
  }),
);
const PruneAnswer = z.object({
  removed: z.array(z.string()),
  kept: z.array(z.string()),
  live: z.array(z.string()),
  notFound: z.array(z.string()),
});

async function call<S extends z.ZodTypeAny>(
  d: Deps,
  host: ExecHost,
  args: readonly string[],
  schema: S,
  opts?: { timeoutMs?: number; input?: string; signal?: AbortSignal },
): Promise<z.infer<S>> {
  const { json } = await d.hostExec.callHost(host, args, opts);
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new HostUnreachableError(
      host.name,
      `it answered ${args[0]} with something that is not umbel's: ${JSON.stringify(json).slice(0, 200)}`,
    );
  }
  return parsed.data;
}

const depsOf = (deps: Partial<Deps> | undefined): Deps => ({ ...defaultDeps, ...deps });

// ---------------------------------------------------------------------------
// Where a session runs
// ---------------------------------------------------------------------------

// The host a named session runs on, or undefined when it is local.
export async function remoteTargetOf(
  name: string,
  env: Env,
  deps?: Partial<Deps>,
): Promise<RemoteTarget | undefined> {
  const d = depsOf(deps);
  const record = await d.hostState.readRemote(name, env);
  if (record === undefined) return undefined;
  const host = (await d.hostState.readHosts(env)).find((h) => h.name === record.host);
  if (host === undefined) {
    throw new UmbelUsageError(
      `Session ${name} runs on host '${record.host}', which is no longer added. ` +
        `Add it again with umbel host add ${record.host}.`,
    );
  }
  return { host, session: record.session };
}

// A name belongs to one host. A session directory here, or a record of a session
// on another host, takes the name everywhere. Whether a worker still has it on the
// host itself is the host's to say, as it is for a local spawn.
async function refuseTakenName(name: string, host: Host, env: Env, d: Deps): Promise<void> {
  const record = await d.hostState.readRemote(name, env);
  if (record !== undefined && (host.kind === 'local' || record.host !== host.name)) {
    throw new UmbelUsageError(`Session name ${name} is in use on host '${record.host}'.`);
  }
  if (host.kind === 'local') return;
  try {
    await d.fs.readMeta(name, env);
  } catch (err) {
    if (err instanceof SessionNotFoundError) return;
    throw err;
  }
  throw new UmbelUsageError(`Session name ${name} is in use on host '${LOCAL_HOST}'.`);
}

// The worker's variables travel to a host by name only: the host command's
// environment carries the value, and on the host it is resolved as a local
// spawn resolves it (umbel#93). A literal, or a reference under another name,
// could only travel on the host's command line, so it is refused.
function envFlags(workerEnv: Record<string, EnvValue> | undefined, host: ExecHost): string[] {
  return Object.entries(workerEnv ?? {}).flatMap(([key, value]) => {
    if (typeof value === 'string') {
      throw new UmbelUsageError(
        `--env ${key}=… cannot travel to host '${host.name}' without putting its value on a ` +
          `command line. Export ${key} and pass --env ${key}; the host reads it by name.`,
      );
    }
    if (value.fromEnv !== key) {
      throw new UmbelUsageError(
        `env ${key} from ${value.fromEnv} cannot travel to host '${host.name}': a host reads a ` +
          `variable by its own name. Export ${key} and pass it by name.`,
      );
    }
    return [`--env=${key}`];
  });
}

// ---------------------------------------------------------------------------
// spawn
// ---------------------------------------------------------------------------

// The host's umbel reads its binary override (UMBEL_CLAUDE_BIN) from the
// environment it inherits, as a local spawn does. The session's record is written
// before the host is asked: an answer that is lost leaves a worker running there,
// and this is all that knows of it.
export async function spawnOn(host: Host, opts: SpawnOpts): Promise<SpawnResult> {
  const d = depsOf(opts.deps);
  const env = opts.env ?? {};
  if (opts.name !== undefined) await refuseTakenName(opts.name, host, env, d);
  if (host.kind === 'local') return await spawn(opts);
  const name = opts.name ?? generateSessionName('anon');
  const flags = [
    `--name=${name}`,
    `--cwd=${opts.cwd}`,
    ...(opts.provider !== undefined ? [`--provider=${opts.provider}`] : []),
    ...(opts.model !== undefined ? [`--model=${opts.model}`] : []),
    ...(opts.allowedTools !== undefined ? [`--allowed-tools=${opts.allowedTools}`] : []),
    ...(opts.permissionMode !== undefined ? [`--permission-mode=${opts.permissionMode}`] : []),
    ...(opts.unattended === true ? ['--unattended'] : []),
    ...(opts.readOnly === true ? ['--read-only'] : []),
    ...(opts.clean === true ? ['--clean'] : []),
    ...envFlags(opts.workerEnv, host),
  ];
  const known = await d.hostState.readRemote(name, env);
  await d.hostState.writeRemote(name, { host: host.name, session: name }, env);
  try {
    return await call(d, host, ['spawn', ...flags], SpawnAnswer, {
      timeoutMs: SPAWN_CALL_TIMEOUT_MS,
    });
  } catch (err) {
    if (err instanceof HostUnreachableError && err.asked) {
      throw new HostUnreachableError(
        host.name,
        `${err.detail}. The worker may be running there: see umbel status ${name}, and end it with umbel kill ${name}`,
      );
    }
    if (known === undefined) await d.hostState.removeRemote(name, env);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The verbs on one session
// ---------------------------------------------------------------------------

async function remoteSend(t: RemoteTarget, opts: SendOpts): Promise<SendResult> {
  return await call(depsOf(opts.deps), t.host, ['send', t.session, '-'], SendAnswer, {
    input: opts.prompt,
  });
}

// The flags a host's wait takes for a condition. A host waits on stop, a file
// or a pattern; a composed condition stays local. The caller's --since goes
// along whatever it waits on.
function untilFlags(condition: WaitCondition, t: RemoteTarget): string[] {
  if (condition === 'stop') return [];
  if ('file' in condition) {
    if (!isAbsolute(condition.file)) {
      throw new UmbelUsageError(
        `A wait on host '${t.host.name}' needs the file's full path there; got '${condition.file}'.`,
      );
    }
    return ['--until=file', `--file=${condition.file}`];
  }
  if ('pattern' in condition) return ['--until=pattern', `--pattern=${condition.pattern}`];
  throw new UmbelUsageError(
    `A wait on host '${t.host.name}' takes stop, a file or a pattern; ` +
      `${Object.keys(condition)[0]} runs only locally.`,
  );
}

const ABORTED: WaitResult = { stopped: false, reason: 'aborted' };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// A loop of bounded rounds until the caller's own deadline. Each round is one
// wait on the host carrying the caller's --since, so a stop that lands between
// rounds is still newer than the baseline; a prompt that lands between them is
// still unreported there, and the next round settles on it. A dropped round
// costs one round: the wait ends unreachable only when the host drops more than
// MAX_DROPPED_ROUNDS in a row, or the deadline passes while it is down. The
// answer that was lost with it may have been a question, which the host counts as
// told, so the host is asked whether the worker still has one.
export async function remoteWait(t: RemoteTarget, opts: WaitOpts): Promise<WaitResult> {
  const d = depsOf(opts.deps);
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
  const since = opts.sinceMtime !== undefined ? [`--since=${opts.sinceMtime}`] : [];
  const until = untilFlags(opts.condition ?? 'stop', t);
  const idle = opts.idleTimeoutMs !== undefined ? [`--idle-timeout=${opts.idleTimeoutMs}ms`] : [];
  const roundMs = Math.max(WAIT_ROUND_MS, (opts.idleTimeoutMs ?? 0) + IDLE_ROUND_MARGIN_MS);
  const calledOff = (): boolean => opts.signal?.aborted === true;
  let dropped = 0;
  for (;;) {
    if (calledOff()) return ABORTED;
    const round = Math.max(1, Math.min(roundMs, deadline - Date.now()));
    try {
      if (dropped > 0) {
        const question = await openQuestion(d, t, opts);
        if (question !== undefined) return question;
      }
      const answer = await call(
        d,
        t.host,
        ['wait', t.session, `--timeout=${round}ms`, ...since, ...until, ...idle],
        WaitAnswer,
        { timeoutMs: round + WAIT_ROUND_SLACK_MS, signal: opts.signal },
      );
      dropped = 0;
      if (answer.reason !== 'timeout' || deadline - Date.now() < MIN_ROUND_MS) {
        return waitResultOf(answer);
      }
    } catch (err) {
      if (calledOff()) return ABORTED;
      if (!(err instanceof HostUnreachableError)) throw err;
      dropped += 1;
      if (dropped > MAX_DROPPED_ROUNDS || Date.now() >= deadline) throw err;
      await sleep(DROPPED_ROUND_PAUSE_MS);
    }
  }
}

async function openQuestion(
  d: Deps,
  t: RemoteTarget,
  { name, signal }: WaitOpts,
): Promise<WaitResult | undefined> {
  const [entry] = await call(d, t.host, ['status', t.session], StatusAnswer, { signal });
  const reason = entry?.needsInputReason;
  if (reason === undefined || !wantsAnswer(reason)) return undefined;
  return {
    stopped: false,
    reason: 'input',
    inputReason: reason,
    message: `the worker is asking something, but the host's answer was lost. Read it with umbel capture ${name}`,
  };
}

function waitResultOf(answer: z.infer<typeof WaitAnswer>): WaitResult {
  const { reason, ...rest } = answer;
  return {
    stopped: isMet(reason),
    reason,
    ...(rest as Omit<WaitResult, 'stopped' | 'reason'>),
  };
}

async function remoteRead(t: RemoteTarget, opts: ReadOpts): Promise<ReadResult> {
  const answer = await call(depsOf(opts.deps), t.host, ['read', t.session], ReadAnswer);
  return answer as ReadResult;
}

async function remoteActionsManifest(t: RemoteTarget, opts: ActionsOpts): Promise<ActionManifest> {
  return await call(depsOf(opts.deps), t.host, ['actions', t.session], ManifestAnswer);
}

async function remoteDiff(t: RemoteTarget, opts: DiffOpts): Promise<string> {
  const range = [
    ...(opts.from !== undefined ? [`--from=${opts.from}`] : []),
    ...(opts.to !== undefined ? [`--to=${opts.to}`] : []),
  ];
  return (await call(depsOf(opts.deps), t.host, ['diff', t.session, ...range], TextAnswer)).text;
}

async function remoteCapture(t: RemoteTarget, opts: CaptureOpts): Promise<CaptureResult> {
  const lines = opts.lines !== undefined ? [`--lines=${opts.lines}`] : [];
  return await call(depsOf(opts.deps), t.host, ['capture', t.session, ...lines], CaptureAnswer);
}

async function remoteLogs(t: RemoteTarget, opts: LogsOpts): Promise<string> {
  return (await call(depsOf(opts.deps), t.host, ['logs', t.session], TextAnswer)).text;
}

async function remoteStatus(t: RemoteTarget, opts: StatusOpts): Promise<StatusEntry[]> {
  const entries = await call(depsOf(opts.deps), t.host, ['status', t.session], StatusAnswer);
  return entries as unknown as StatusEntry[];
}

// The verbs on one named session, bound to where it runs.
export interface SessionVerbs {
  // `local`, or the name of the host the session runs on.
  host: string;
  send(opts: SendOpts): Promise<SendResult>;
  wait(opts: WaitOpts): Promise<WaitResult>;
  read(opts: ReadOpts): Promise<ReadResult>;
  actionsManifest(opts: ActionsOpts): Promise<ActionManifest>;
  actions(opts: ActionsOpts): Promise<string>;
  diff(opts: DiffOpts): Promise<string>;
  capture(opts: CaptureOpts): Promise<CaptureResult>;
  logs(opts: LogsOpts): Promise<string>;
  status(opts: StatusOpts): Promise<StatusEntry[]>;
}

const LOCAL_VERBS: SessionVerbs = {
  host: LOCAL_HOST,
  send,
  wait: waitFor,
  read,
  actionsManifest,
  actions,
  diff,
  capture,
  logs,
  status,
};

export async function verbsFor(
  name: string,
  env: Env,
  deps?: Partial<Deps>,
): Promise<SessionVerbs> {
  const t = await remoteTargetOf(name, env, deps);
  if (t === undefined) return LOCAL_VERBS;
  return {
    host: t.host.name,
    send: (opts) => remoteSend(t, opts),
    wait: (opts) => remoteWait(t, opts),
    read: (opts) => remoteRead(t, opts),
    actionsManifest: (opts) => remoteActionsManifest(t, opts),
    actions: (opts) => describeActions(() => remoteActionsManifest(t, opts)),
    diff: (opts) => remoteDiff(t, opts),
    capture: (opts) => remoteCapture(t, opts),
    logs: (opts) => remoteLogs(t, opts),
    status: (opts) => remoteStatus(t, opts),
  };
}

// ---------------------------------------------------------------------------
// Listings and cleanup across hosts
// ---------------------------------------------------------------------------

export type HostedStatusEntry = StatusEntry & { host: string };

export interface Listing {
  entries: HostedStatusEntry[];
  // Hosts that held sessions and did not answer. Their sessions are missing
  // from the entries; the face says so instead of failing the whole listing.
  unreachable: HostUnreachableError[];
}

// Local sessions, then each host's sessions this state root has a record of.
// A session on a host that this caller did not spawn is not listed: no verb
// here could reach it. A named session is answered where it runs, and a host
// that does not answer it is an error.
export async function statusEverywhere(opts: StatusOpts): Promise<Listing> {
  const env = opts.env ?? {};
  const d = depsOf(opts.deps);
  if (opts.name !== undefined) {
    if (opts.repo !== undefined) {
      throw new UmbelUsageError('status takes a session name or a repository, not both.');
    }
    const v = await verbsFor(opts.name, env, opts.deps);
    const entries = (await v.status(opts)).map((e) => ({ ...e, host: v.host }));
    return { entries, unreachable: [] };
  }
  const local = (await status(opts)).map((e) => ({ ...e, host: LOCAL_HOST }));
  const byHost = groupByHost(await d.hostState.listRemote(env));
  const hosts = await d.hostState.readHosts(env);
  const remote: HostedStatusEntry[] = [];
  const unreachable: HostUnreachableError[] = [];
  for (const [hostName, sessions] of byHost) {
    const host = hosts.find((h) => h.name === hostName);
    if (host === undefined) continue;
    const listing = [
      'status',
      ...(opts.all === true ? ['--all'] : []),
      ...(opts.repo !== undefined ? [`--repo=${opts.repo}`] : []),
    ];
    let entries: StatusEntry[];
    try {
      entries = (await call(d, host, listing, StatusAnswer)) as unknown as StatusEntry[];
    } catch (err) {
      if (!(err instanceof HostUnreachableError)) throw err;
      unreachable.push(err);
      continue;
    }
    const localNameOf = new Map(sessions.map(([local, session]) => [session, local]));
    for (const entry of entries) {
      const localName = localNameOf.get(entry.name);
      if (localName === undefined) continue;
      remote.push({ ...entry, name: SessionNameSchema.parse(localName), host: hostName });
    }
  }
  return { entries: [...local, ...remote], unreachable };
}

// [local name, session on host] pairs, per host name.
function groupByHost(
  records: ReadonlyArray<readonly [string, { host: string; session: string }]>,
): Map<string, Array<[string, string]>> {
  const out = new Map<string, Array<[string, string]>>();
  for (const [name, record] of records) {
    const list = out.get(record.host) ?? [];
    list.push([name, record.session]);
    out.set(record.host, list);
  }
  return out;
}

// Names split by where they run: local names, and per host the targets.
async function splitByHost(
  names: readonly string[],
  env: Env,
  deps: Partial<Deps> | undefined,
): Promise<{ local: string[]; remote: Map<string, Array<[string, RemoteTarget]>> }> {
  const local: string[] = [];
  const remote = new Map<string, Array<[string, RemoteTarget]>>();
  for (const name of names) {
    const t = await remoteTargetOf(name, env, deps);
    if (t === undefined) {
      local.push(name);
      continue;
    }
    const list = remote.get(t.host.name) ?? [];
    list.push([name, t]);
    remote.set(t.host.name, list);
  }
  return { local, remote };
}

// What became of each session asked for, and the hosts that did not answer.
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
  const d = depsOf(opts.deps);
  const { local, remote } = await splitByHost(names, env, opts.deps);
  const results = new Map<string, KillResult>();
  if (local.length > 0) {
    for (const r of await killMany({ ...opts, names: local })) results.set(r.name, r);
  }
  const unreachable: HostUnreachableError[] = [];
  for (const targets of remote.values()) {
    const host = targets[0]?.[1].host;
    if (host === undefined) continue;
    let answer: z.infer<typeof KillAnswer>;
    try {
      answer = await call(
        d,
        host,
        [
          'kill',
          ...targets.map(([, t]) => t.session),
          ...(opts.purge === true ? ['--purge'] : []),
          ...(opts.dryRun === true ? ['--dry-run'] : []),
        ],
        KillAnswer,
      );
    } catch (err) {
      if (!(err instanceof HostUnreachableError)) throw err;
      unreachable.push(err);
      for (const [name] of targets) {
        results.set(name, { name, outcome: 'failed', error: err.message });
      }
      continue;
    }
    for (const [name, t] of targets) {
      const r = answer.find((a) => a.name === t.session) ?? {
        name: t.session,
        outcome: 'failed' as const,
        error: `host '${host.name}' did not report it`,
      };
      results.set(name, { ...r, name });
      const gone = r.outcome !== 'failed';
      if (opts.purge === true && opts.dryRun !== true && gone) {
        await d.hostState.removeRemote(name, env);
      }
    }
  }
  return {
    results: [...new Set(names)].flatMap((name) => results.get(name) ?? []),
    unreachable,
  };
}

// What a prune across hosts took, and the hosts that did not answer. Their
// sessions are left as they were; the face says which.
export type SweepResult = PruneResult & { unreachable: HostUnreachableError[] };

// prune by name reaches every host. A plain prune sweeps local tombstones and
// the dead sessions this state root spawned on each host, with their records;
// a record whose host no longer knows the session goes too. A selector
// (prefix, repo) picks local sessions only.
export async function pruneEverywhere(opts: PruneOpts): Promise<SweepResult> {
  const names = opts.names ?? [];
  const env = opts.env ?? {};
  const d = depsOf(opts.deps);
  if (names.length === 0) {
    const out = await prune(opts);
    if (opts.prefix !== undefined || opts.repo !== undefined) return { ...out, unreachable: [] };
    const hosts = await d.hostState.readHosts(env);
    const remote = new Map<string, Array<[string, RemoteTarget]>>();
    for (const [hostName, sessions] of groupByHost(await d.hostState.listRemote(env))) {
      const host = hosts.find((h) => h.name === hostName);
      if (host === undefined) continue;
      remote.set(
        hostName,
        sessions.map(([local, session]) => [local, { host, session }]),
      );
    }
    const unreachable = await pruneOnHosts(remote, opts, out, 'sweep', d, env);
    return { ...out, unreachable };
  }
  checkSelection('prune', opts);
  const { local, remote } = await splitByHost(names, env, opts.deps);
  const out: PruneResult =
    local.length > 0
      ? await prune({ ...opts, names: local })
      : { removed: [], kept: [], live: [], notFound: [], runs: [], transcripts: [], refused: [] };
  const unreachable = await pruneOnHosts(remote, opts, out, 'named', d, env);
  return { ...out, unreachable };
}

// Prunes the given sessions on each host, by name, and adds what each host
// reports to `out`. A named prune reports a live or unknown session as asked;
// a sweep passes over a live one, as the local sweep does, and counts the
// record of a session its host no longer knows as removed.
async function pruneOnHosts(
  remote: Map<string, Array<[string, RemoteTarget]>>,
  opts: PruneOpts,
  out: PruneResult,
  mode: 'named' | 'sweep',
  d: Deps,
  env: Env,
): Promise<HostUnreachableError[]> {
  const unreachable: HostUnreachableError[] = [];
  for (const targets of remote.values()) {
    const host = targets[0]?.[1].host;
    if (host === undefined) continue;
    let answer: z.infer<typeof PruneAnswer>;
    try {
      answer = await call(
        d,
        host,
        [
          'prune',
          ...targets.map(([, t]) => t.session),
          ...(opts.dryRun === true ? ['--dry-run'] : []),
          ...(opts.olderThanMs !== undefined ? [`--older-than=${opts.olderThanMs}ms`] : []),
        ],
        PruneAnswer,
      );
    } catch (err) {
      if (!(err instanceof HostUnreachableError)) throw err;
      unreachable.push(err);
      continue;
    }
    const localName = new Map(targets.map(([name, t]) => [t.session, name]));
    const named = (list: string[]): string[] => list.map((s) => localName.get(s) ?? s);
    const removed = named(answer.removed);
    const notFound = named(answer.notFound);
    out.kept.push(...named(answer.kept));
    if (mode === 'named') {
      out.removed.push(...removed);
      out.live.push(...named(answer.live));
      out.notFound.push(...notFound);
    } else {
      out.removed.push(...removed, ...notFound);
    }
    if (opts.dryRun !== true) {
      for (const name of [...removed, ...notFound]) await d.hostState.removeRemote(name, env);
    }
  }
  return unreachable;
}
