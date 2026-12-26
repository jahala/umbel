import type { PaneState } from '../../adapters/tmux.ts';
import type { Env } from '../../core/env.ts';
import { mapLimit } from '../../core/map-limit.ts';
import { classifyNotification, type NeedsInputReason } from '../../core/notification.ts';
import { type RunningCommand, runningCommands } from '../../core/procs.ts';
import { getProvider } from '../../core/providers/registry.ts';
import type { AgentProvider } from '../../core/providers/types.ts';
import { parseQuota, parseStatuslineModel, type Quota } from '../../core/quota.ts';
import type { Session } from '../../core/session.ts';
import { notificationStands, type TurnMarks, turnOpen } from '../../core/turn.ts';
import type { Workspace } from '../../core/workspace.ts';
import { readDeathCause } from '../death-record.ts';
import type { Deps } from '../deps.ts';
import { defaultDeps } from '../deps.ts';
import { resolveWantedRepo } from '../select.ts';
import { readOnce, transcriptPath } from '../transcript.ts';
import { readTurnMarks } from '../turn-marks.ts';

// ---------------------------------------------------------------------------
// StatusEntry / StatusOpts
// ---------------------------------------------------------------------------

// What a worker is doing, in one word, for the table's STATUS column and the
// same field in JSON (umbel#71). `alive` is the honest answer when the provider
// offers no signal that says a turn began, so busy and idle are never guessed.
export const WORKER_STATES = ['starting', 'busy', 'idle', 'input', 'dead', 'alive'] as const;
type WorkerState = (typeof WORKER_STATES)[number];

export interface StatusEntry extends Session {
  alive: boolean;
  // starting: its spawn has not finished, or was interrupted. busy: a turn is open (its start is newer than the last stop); idle: no turn
  // is open; input: the worker is waiting on a person; dead: gone. alive: no
  // turn-start signal, so only liveness can be told.
  state: WorkerState;
  // Newest of the events log (hook fires) and the worker's transcript, so a
  // long turn shows activity while no hook fires (umbel#71).
  lastActivityAt?: number;
  // The model the provider reports for itself, when the spawn named none:
  // claude's statusline payload, else the transcript's usage (umbel#69). Absent
  // when the spawn's --model is set, or when the provider reports no model.
  reportedModel?: string;
  // True when the worker is awaiting the user — the latest notification (newer
  // than the last turn-end) classifies as a real awaiting event, not an
  // informational one (auth_success / elicitation completion).
  needsInput: boolean;
  // Why it's awaiting, when needsInput: permission (blocked on a tool prompt),
  // idle (done + idle), or question (elicitation). Absent when not awaiting.
  needsInputReason?: NeedsInputReason;
  // Best-effort pending tool, when the notification carries one. Absent for
  // Claude's main permission prompt (it omits the tool from the hook payload).
  pendingTool?: string;
  // When the worker has a model request out and unanswered: the request's
  // timestamp. A slow model leaves the pane, the events dir and the transcript
  // still, so this is what tells it from a wedged worker (umbel#117). Absent
  // when nothing is in flight, or when the provider's transcript cannot say.
  awaitingProviderSince?: string;
  // Commands the worker's CLI still has running in its pane — a background
  // command it started and left behind when the turn ended. Empty when none or
  // when the worker is gone. A non-empty list means the turn finished but its
  // work did not (jahala/umbel#106). Absent when the process list cannot be read.
  runningCommands?: RunningCommand[];
  // What the worker has done to its cwd, measured from the HEAD spawn recorded:
  // branch and HEAD, the commits since spawn, and the changed and untracked
  // files plus the diff stat (umbel#153). null outside a git repository. Read
  // with no optional locks, so it never disturbs a commit the worker is making.
  workspace: Workspace | null;
  // Subscription rate-limit usage, when the provider reports any. Absent is the
  // normal case and means no limit pressure was reported — a caller can re-cast
  // a node to another provider before dispatch instead of losing its work to a
  // limit dialog mid-turn.
  quota?: Quota;
  // Set once the worker is gone: what its pane recorded of the death — the
  // status it exited with, absent when a signal killed it — and when that was
  // written down, which only a death someone waited for has. A caller reads the
  // cause without a pane of its own.
  dead?: { exitCode?: number; at?: number };
}

export interface StatusOpts {
  name?: string;
  // Include sessions whose worker is gone. Off by default: a machine that has
  // spawned workers all day holds hundreds of tombstones, and a caller asking
  // "what is running" wants the few live ones (umbel#70). A named session is
  // always answered, dead or not.
  all?: boolean;
  // Only sessions of this repository. A path anywhere inside a repository
  // resolves to that repository's main worktree, so a caller can pass its own
  // worktree and still meet its siblings (umbel#65).
  repo?: string;
  env?: Env;
  deps?: Partial<Deps>;
}

// ---------------------------------------------------------------------------
// describe: one session with its liveness, state, activity and work
// ---------------------------------------------------------------------------

// The process listing, read once per status call whatever the size of the fleet.
type ProcessList = () => Promise<string>;

async function describe(
  session: Session,
  pane: PaneState,
  processList: ProcessList,
  d: Deps,
  env: Env,
): Promise<StatusEntry> {
  const { name } = session;
  const provider = getProvider(session.provider);
  // Alive is the pane, not the session: remain-on-exit keeps a dead worker's
  // session standing.
  const alive = pane.exists && !pane.dead;
  const [starting, marks, asked, statusline, transcript, logAt, workspace, dead, commands] =
    await Promise.all([
      d.claims.claimState('spawning', name, env),
      readTurnMarks(name, d, env),
      d.fs.readEvent(name, 'notification', env),
      d.fs.readEvent(name, 'quota', env),
      transcriptPath(name, d, env),
      d.fs.eventMtime(name, 'log', env),
      d.git.workspace(session.cwd, session.baseHead),
      deathOf(name, pane, d, env),
      pane.pid === undefined
        ? []
        : processList().then(
            (ps) => runningCommands(ps, pane.pid ?? 0),
            () => undefined,
          ),
    ]);
  const input = notificationStands(marks) ? classifyNotification(asked) : undefined;
  const needsInputReason = input?.reason ?? undefined;
  const [worked, transcriptAt] = await Promise.all([
    readWork(session, provider, alive, transcript, d, env),
    transcript === '' ? 0 : d.fs.fileMtime(transcript),
  ]);
  // A hook fires only at a turn's boundaries, so the events log leaves a long
  // turn still; the transcript grows as the worker writes (umbel#71).
  const lastActivityAt = Math.max(logAt, transcriptAt);
  return {
    ...session,
    alive,
    // A turn that failed has ended, whether or not its CLI fired a stop for it.
    state:
      alive && starting !== undefined
        ? 'starting'
        : workerState(alive, needsInputReason, session, {
            ...marks,
            stop: Math.max(
              marks.stop,
              worked.failedAt ?? 0,
              input?.failed ? marks.notification : 0,
            ),
          }),
    lastActivityAt: lastActivityAt > 0 ? lastActivityAt : undefined,
    reportedModel:
      session.model === undefined ? (parseStatuslineModel(statusline) ?? worked.model) : undefined,
    needsInput: needsInputReason !== undefined,
    needsInputReason,
    pendingTool: needsInputReason === undefined ? undefined : input?.tool,
    awaitingProviderSince: worked.awaitingSince,
    runningCommands: commands,
    workspace,
    quota: parseQuota(statusline) ?? undefined,
    dead,
  };
}

// How it went: the record written when the death was found, or, for a worker
// nobody was waiting on, what its launch wrapper and its pane hold.
async function deathOf(
  name: string,
  pane: PaneState,
  d: Deps,
  env: Env,
): Promise<StatusEntry['dead']> {
  const record = await d.fs.readDead(name, env);
  if (record !== null) return { at: record.at, exitCode: record.exitCode };
  if (!pane.dead) return undefined;
  const { exitCode } = await readDeathCause(d, name, pane, env);
  return exitCode === undefined ? undefined : { exitCode };
}

// What only the transcript says: the model the provider ran (umbel#69), and
// whether a request is in flight (umbel#117). A worker with nothing in flight,
// or no transcript yet, has neither. opencode answers from an export, which
// runs a process, so a tombstone is not asked.
async function readWork(
  session: Session,
  provider: AgentProvider,
  alive: boolean,
  transcript: string,
  d: Deps,
  env: Env,
): Promise<{ model?: string; awaitingSince?: string; failedAt?: number }> {
  try {
    let content: string | undefined;
    if (provider.exportTranscript === undefined) {
      if (transcript !== '') content = await d.fs.readTextTail(transcript);
    } else if (alive && session.model === undefined) {
      content = await readOnce(session, provider, d, env);
    }
    if (content === undefined) return {};
    return {
      model: provider.extractUsage?.(content)?.model,
      awaitingSince: alive ? provider.requestInFlight?.(content) : undefined,
      failedAt: provider.turnFailure?.(content)?.at,
    };
  } catch {
    // An unreadable transcript is no reason to fail a listing.
    return {};
  }
}

// PURE. A gone worker is dead whatever its files say, and one waiting on a
// person is `input` even mid-turn. claude's done-and-idle prompt is a
// notification too, but it means the worker finished, so it reads idle. Where
// the provider reports no turn start and umbel has sent nothing, nothing can
// tell a turn in progress from an idle prompt, and the answer is `alive`.
function workerState(
  alive: boolean,
  needsInput: NeedsInputReason | undefined,
  session: Session,
  marks: TurnMarks,
): WorkerState {
  if (!alive) return 'dead';
  if (needsInput !== undefined) return needsInput === 'idle' ? 'idle' : 'input';
  if (session.turnStartEvent === undefined && marks.sent === 0) return 'alive';
  return turnOpen(marks) ? 'busy' : 'idle';
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

// Each session described runs git a few times.
const DESCRIBED_AT_ONCE = 8;
const READ_AT_ONCE = 64;

export async function status(opts: StatusOpts): Promise<StatusEntry[]> {
  const d = { ...defaultDeps, ...opts.deps };
  const env = opts.env ?? {};
  let listed: Promise<string> | undefined;
  const processList: ProcessList = () => (listed ??= d.procs.list());

  if (opts.name !== undefined) {
    const session = await d.fs.readMeta(opts.name, env);
    return [await describe(session, await d.tmux.paneState(opts.name, env), processList, d, env)];
  }

  // One tmux call says which workers live, so a listing opens no record and runs
  // no git for the hundreds of tombstones it will not show.
  const panes = await d.tmux.paneStates(env);
  const paneOf = (name: string): PaneState => panes.get(name) ?? d.tmux.NO_PANE;
  const isAlive = (name: string): boolean => paneOf(name).exists && !paneOf(name).dead;
  const names = (await d.fs.listSessionNames(env)).filter((n) => opts.all === true || isAlive(n));
  const wantedRepo = opts.repo === undefined ? undefined : await resolveWantedRepo(opts.repo, d);
  // A record that cannot be read names no session to list.
  const records = await mapLimit(names, READ_AT_ONCE, (name) =>
    d.fs.readMeta(name, env).catch(() => undefined),
  );
  const sessions = records
    .filter((s) => s !== undefined)
    .filter((s) => wantedRepo === undefined || s.repo === wantedRepo)
    .sort((a, b) => a.createdAt - b.createdAt);
  return await mapLimit(sessions, DESCRIBED_AT_ONCE, (session) =>
    describe(session, paneOf(session.name), processList, d, env),
  );
}
