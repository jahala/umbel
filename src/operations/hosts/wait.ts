import { isAbsolute } from 'node:path';
import { HostUnreachableError, UmbelUsageError } from '../../core/errors.ts';
import { wantsAnswer } from '../../core/turn.ts';
import type { WaitCondition } from '../../core/wait.ts';
import { isMet } from '../../core/wait-reasons.ts';
import { type Deps, defaultDeps } from '../deps.ts';
import type { StatusEntry } from '../views/status.ts';
import type { WaitResult } from '../wait/result.ts';
import { DEFAULT_WAIT_TIMEOUT_MS, type WaitOpts } from '../wait/wait.ts';
import { call, StatusAnswer, WaitAnswer } from './call.ts';
import type { RemoteTarget } from './targets.ts';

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

const ABORTED: WaitResult = { stopped: false, reason: 'aborted' };

// A loop of bounded rounds until the caller's own deadline. Each round is one
// wait on the host carrying the caller's --since, so a stop that lands between
// rounds is still newer than the baseline; a prompt that lands between them is
// still unreported there, and the next round settles on it. A dropped round
// costs one round: the wait ends unreachable only when the host drops more than
// MAX_DROPPED_ROUNDS in a row, or the deadline passes while it is down. The
// answer that was lost with it may have been a question, which the host counts as
// told, so the host is asked whether the worker still has one.
export async function remoteWait(t: RemoteTarget, opts: WaitOpts): Promise<WaitResult> {
  const d = { ...defaultDeps, ...opts.deps };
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
      const answer = await call<Omit<WaitResult, 'stopped'>>(
        d,
        t.host,
        ['wait', t.session, `--timeout=${round}ms`, ...since, ...until, ...idle],
        WaitAnswer,
        { timeoutMs: round + WAIT_ROUND_SLACK_MS, signal: opts.signal },
      );
      dropped = 0;
      if (answer.reason !== 'timeout' || deadline - Date.now() < MIN_ROUND_MS) {
        return { ...answer, stopped: isMet(answer.reason) };
      }
    } catch (err) {
      if (calledOff()) return ABORTED;
      if (!(err instanceof HostUnreachableError)) throw err;
      dropped += 1;
      if (dropped > MAX_DROPPED_ROUNDS || Date.now() >= deadline) throw err;
      await Bun.sleep(DROPPED_ROUND_PAUSE_MS);
    }
  }
}

async function openQuestion(
  d: Deps,
  t: RemoteTarget,
  { name, signal }: WaitOpts,
): Promise<WaitResult | undefined> {
  const [entry] = await call<StatusEntry[]>(d, t.host, ['status', t.session], StatusAnswer, {
    signal,
  });
  const reason = entry?.needsInputReason;
  if (reason === undefined || !wantsAnswer(reason)) return undefined;
  return {
    stopped: false,
    reason: 'input',
    inputReason: reason,
    message: `the worker is asking something, but the host's answer was lost. Read it with umbel capture ${name}`,
  };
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
