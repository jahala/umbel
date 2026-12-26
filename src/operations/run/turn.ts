import type { Env } from '../../core/env.ts';
import { TurnFailedError } from '../../core/errors.ts';
import type { WaitCondition } from '../../core/wait.ts';
import { isMet } from '../../core/wait-reasons.ts';
import type { Deps } from '../deps.ts';
import type { SessionVerbs } from '../hosts/verbs.ts';

export interface RunTurnOpts {
  name: string;
  prompt: string;
  condition?: WaitCondition;
  timeoutMs?: number;
  signal?: AbortSignal;
  env: Env;
  deps?: Partial<Deps>;
}

// One turn from the prompt to its end, for a caller that asked for the whole of
// it in one call. Anything but the condition being met is a failure, since
// nobody is there to answer the worker.
export async function runTurn(verbs: SessionVerbs, opts: RunTurnOpts): Promise<void> {
  const { name, prompt, condition, timeoutMs, signal, env, deps } = opts;
  // It may have been cancelled while its worker was starting.
  if (signal?.aborted === true) throw new TurnFailedError(name, 'aborted');
  const { sinceMtime } = await verbs.send({ name, prompt, env, deps });
  const result = await verbs.wait({
    name,
    sinceMtime,
    condition,
    timeoutMs,
    signal,
    env,
    deps,
  });
  if (!isMet(result.reason)) throw new TurnFailedError(name, result.reason, result.message);
}
