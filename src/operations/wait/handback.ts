import type { TurnFailure } from '../../core/providers/types.ts';
import { readTranscript, TURN_END_SETTLE_MS } from '../transcript.ts';
import type { WaitResult } from './result.ts';
import type { Worker } from './worker.ts';

// A stop is not a promise that the transcript holds the turn yet (umbel#86). It
// is reported once the final message is readable, or with a message saying that
// it was not. The turn's usage comes from the same read, and so does its failure:
// agy and opencode fire their stop for a turn that ended in an error too.
export async function handback(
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
