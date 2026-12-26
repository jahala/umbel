import type { Env } from '../core/env.ts';
import { getProvider } from '../core/providers/registry.ts';
import type { TurnFailure } from '../core/providers/types.ts';
import { turnOpen } from '../core/turn.ts';
import {
  type ConditionReason,
  deadlineOf,
  metBy,
  readsOf,
  type WaitCondition,
} from '../core/wait.ts';
import { commandsLeftRunning } from './commands.ts';
import type { Deps } from './deps.ts';
import { defaultDeps } from './deps.ts';
import { readTranscript, TURN_END_SETTLE_MS } from './transcript.ts';
import { readTurnMarks } from './turn-marks.ts';
import { deathWatch } from './wait-death.ts';
import { failedTurn, failureWatch } from './wait-failure.ts';
import { idleWatch } from './wait-idle.ts';
import { type InputWatch, inputWatch, signInResult } from './wait-input.ts';
import type { WaitResult } from './wait-result.ts';
import { isSameWorker, snapshot, type Worker } from './worker.ts';

export interface WaitOpts {
  name: string;
  // Default: stop.
  condition?: WaitCondition;
  // The stop mtime to wait past, as send returned it. Default: with a turn open,
  // the stop of the turn before it; with none open, any stop will do.
  sinceMtime?: number;
  signal?: AbortSignal;
  env?: Env;
  // The deadline, unless the condition sets its own.
  timeoutMs?: number;
  // Opt-in idle net: settle 'idle' when nothing the worker touches (its pane,
  // its events, its transcript) has moved for this long. Off by default: a
  // worker may run a long silent tool call.
  idleTimeoutMs?: number;
  deps?: Partial<Deps>;
}

export const DEFAULT_WAIT_TIMEOUT_MS = 30 * 60 * 1000;
// How often the wait looks at the files the hooks touch, a stat or two each.
const LOOK_EVERY_MS = 100;
// How often it asks tmux about the pane, which starts a process.
const PROBE_EVERY_MS = 500;
// How long past its deadline a wait may spend capturing the pane for its
// timeout. A tmux that has not answered by then no longer holds the wait
// (umbel#98).
export const DEADLINE_GRACE_MS = 2000;
// setTimeout fires at once for anything longer.
const MAX_TIMER_MS = 2 ** 31 - 1;
// The scrollback a pattern is matched on.
const PATTERN_LINES = 200;

const ABORTED: WaitResult = { stopped: false, reason: 'aborted' };

// Looks at the worker until its condition holds, it needs a person, it dies, or
// the deadline passes. One look at a time, so nothing in here races itself; the
// deadline and the caller's abort are the only two things that run beside it.
export async function waitFor(opts: WaitOpts): Promise<WaitResult> {
  const d = { ...defaultDeps, ...opts.deps };
  const env = opts.env ?? {};
  if (opts.signal?.aborted === true) return ABORTED;
  const session = await d.fs.readMeta(opts.name, env);
  const worker: Worker = {
    name: opts.name,
    session,
    provider: getProvider(session.provider),
    d,
    env,
  };
  const condition = opts.condition ?? 'stop';
  const limitMs = deadlineOf(condition) ?? opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;

  const over = new AbortController();
  // A stop being read out outranks the deadline, and that read is bounded.
  let handingBack = false;
  const death = deathWatch(worker);
  let input: InputWatch | undefined;

  async function look(): Promise<WaitResult> {
    const startedAt = Date.now();
    const marks = await readTurnMarks(worker.name, d, env);
    const since = opts.sinceMtime ?? (turnOpen(marks) ? marks.stop : 0);
    input = await inputWatch(worker);
    const failure = failureWatch(worker);
    const idle =
      opts.idleTimeoutMs === undefined ? undefined : idleWatch(worker, opts.idleTimeoutMs);
    const reads = readsOf(condition);
    let pane = '';
    let probeAt = 0;

    const holds = async (): Promise<ConditionReason | undefined> => {
      const stop = await d.fs.eventMtime(worker.name, 'stop', env);
      const present = await Promise.all(
        reads.files.map(async (path) => ((await d.fs.fileMtime(path)) > 0 ? [path] : [])),
      );
      const elapsedMs = Date.now() - startedAt;
      const met = metBy(condition, {
        stopped: stop > since,
        existing: new Set(present.flat()),
        pane,
        elapsedMs,
      });
      return met ?? (elapsedMs >= limitMs ? 'timeout' : undefined);
    };

    const settle = async (reason: ConditionReason): Promise<WaitResult> => {
      if (reason === 'timeout') {
        return { stopped: false, reason, paneSnapshot: await snapshot(worker) };
      }
      if (reason !== 'stop') return { stopped: true, reason };
      handingBack = true;
      const { failure, ...turn } = await handback(worker);
      if (failure !== undefined) return await failedTurn(worker, failure);
      return {
        stopped: true,
        reason,
        ...turn,
        runningCommands: await commandsLeftRunning(worker.name, d, env),
      };
    };

    while (!over.signal.aborted) {
      const probe = Date.now() >= probeAt;
      if (probe) {
        probeAt = Date.now() + PROBE_EVERY_MS;
        if (reads.pane)
          pane = await d.tmux.capturePane(worker.name, PATTERN_LINES, env).catch(() => '');
      }
      const met = await holds();
      // The name may have gone to another worker, whose turns are not this one's.
      if ((met !== undefined || probe) && !(await isSameWorker(worker))) return death.gone();
      if (met !== undefined) return await settle(met);

      // Before liveness: a worker that is blocked on a prompt is alive.
      const asked = await input.look();
      if (asked !== undefined) return asked;
      if (probe) {
        const died = await death.look();
        if (died !== undefined) {
          // The worker may have finished its turn in the instant before it went.
          const last = await holds();
          return last !== undefined && last !== 'timeout' ? await settle(last) : await died();
        }
        const failed = await failure();
        if (failed !== undefined) return failed;
        const signIn = signInResult(worker, death.lastPane());
        if (signIn !== undefined) return signIn;
      }
      const still = await idle?.();
      if (still !== undefined) return still;
      await Bun.sleep(LOOK_EVERY_MS);
    }
    return ABORTED;
  }

  // Every look awaits tmux, and a tmux that does not answer ends none of them: a
  // wait asked for 120s held for 46 minutes (umbel#98). So the deadline also
  // ends the wait on its own, with the last pane seen alive.
  const deadline = new Promise<WaitResult>((resolve) => {
    const timer = setTimeout(
      () => {
        if (handingBack) return;
        const paneSnapshot = death.lastPane();
        const shown =
          paneSnapshot === undefined
            ? 'no pane was captured'
            : 'the pane shown is the last one seen while the worker was alive';
        resolve({
          stopped: false,
          reason: 'timeout',
          message: `tmux did not answer within ${DEADLINE_GRACE_MS / 1000}s of the deadline; ${shown}`,
          paneSnapshot,
        });
      },
      Math.min(limitMs + DEADLINE_GRACE_MS, MAX_TIMER_MS),
    );
    over.signal.addEventListener('abort', () => clearTimeout(timer));
  });
  const aborted = new Promise<WaitResult>((resolve) => {
    opts.signal?.addEventListener('abort', () => resolve(ABORTED), { signal: over.signal });
  });

  try {
    const result = await Promise.race([look(), deadline, aborted]);
    await input?.told(result);
    return result;
  } finally {
    over.abort();
  }
}

// A stop is not a promise that the transcript holds the turn yet (umbel#86). It
// is reported once the final message is readable, or with a message saying that
// it was not. The turn's usage comes from the same read, and so does its failure:
// agy and opencode fire their stop for a turn that ended in an error too.
async function handback(
  worker: Worker,
): Promise<Pick<WaitResult, 'message' | 'usage'> & { failure?: TurnFailure }> {
  const { session, provider, d, env } = worker;
  if (provider.turnEnded === undefined && provider.extractUsage === undefined) return {};
  const transcript = await readTranscript(session, d, env).catch(() => undefined);
  const failure = transcript && provider.turnFailure?.(transcript.content);
  if (failure !== undefined) return { failure };
  if (transcript?.ended === true) return { usage: provider.extractUsage?.(transcript.content) };
  if (provider.turnEnded === undefined) return {};
  return {
    message: `the worker stopped, but its final message was not in the transcript within ${TURN_END_SETTLE_MS / 1000}s; read may return an earlier message`,
  };
}
