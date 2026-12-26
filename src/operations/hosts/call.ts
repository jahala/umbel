import { z } from 'zod';
import { HostUnreachableError } from '../../core/errors.ts';
import type { ExecHost } from '../../core/host.ts';
import { NEEDS_INPUT_REASONS } from '../../core/notification.ts';
import { SessionSchema } from '../../core/session.ts';
import { WAIT_REASONS } from '../../core/wait-reasons.ts';
import { KILL_OUTCOMES } from '../cleanup/kill.ts';
import type { Deps } from '../deps.ts';
import { WORKER_STATES } from '../views/status.ts';

// One verb on a host, run as `<prefix> <verb> ... --json`. Each schema proves that
// the answer is umbel's and has what this side reads. The answer's type is the local
// operation's, since both ends run the same umbel.

export const SpawnAnswer = z.object({ session: SessionSchema });
export const SendAnswer = z.object({ sinceMtime: z.number() });
export const WaitAnswer = z.object({
  reason: z.enum(WAIT_REASONS),
  inputReason: z.enum(NEEDS_INPUT_REASONS).optional(),
  message: z.string().optional(),
  exitCode: z.number().optional(),
  paneSnapshot: z.string().optional(),
  runningCommands: z.array(z.object({ pid: z.number(), command: z.string() })).optional(),
  usage: z.object({}).passthrough().optional(),
});
export const ReadAnswer = z.object({
  text: z.string(),
  usage: z.object({}).passthrough().optional(),
});
export const TextAnswer = z.object({ text: z.string() });
export const CaptureAnswer = z.object({ text: z.string(), source: z.enum(['pane', 'dead']) });
export const ManifestAnswer = z.object({
  toolsUsed: z.record(z.string(), z.number()),
  filesRead: z.array(z.string()),
  filesEdited: z.array(z.string()),
  filesWritten: z.array(z.string()),
  bashCommands: z.array(z.string()),
  errors: z.array(z.string()),
  finalMessage: z.string(),
  turnCount: z.number(),
});
export const StatusAnswer = z.array(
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
export const KillAnswer = z.array(
  z.object({
    name: z.string(),
    outcome: z.enum(KILL_OUTCOMES),
    error: z.string().optional(),
  }),
);
export const PruneAnswer = z.object({
  removed: z.array(z.string()),
  kept: z.array(z.string()),
  live: z.array(z.string()),
  notFound: z.array(z.string()),
});

export interface CallOpts {
  timeoutMs?: number;
  input?: string;
  signal?: AbortSignal;
}

export async function call<T>(
  d: Deps,
  host: ExecHost,
  args: readonly string[],
  schema: z.ZodType,
  opts?: CallOpts,
): Promise<T> {
  const { json } = await d.hostExec.callHost(host, args, opts);
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new HostUnreachableError(
      host.name,
      `it answered ${args[0]} with something that is not umbel's: ${JSON.stringify(json).slice(0, 200)}`,
    );
  }
  return parsed.data as T;
}
