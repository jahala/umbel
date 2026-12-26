import { z } from 'zod';

// ---------------------------------------------------------------------------
// A session's name
// ---------------------------------------------------------------------------

export const SessionNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
  .brand<'SessionName'>();

export const isValidSessionName = (name: string): boolean =>
  SessionNameSchema.safeParse(name).success;

const SUFFIX_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';
const SUFFIX_LENGTH = 6;

export function generateSessionName(prefix = 'anon', random: () => number = Math.random): string {
  const suffix = Array.from(
    { length: SUFFIX_LENGTH },
    () => SUFFIX_CHARS[Math.floor(random() * SUFFIX_CHARS.length)],
  );
  return `${prefix}-${suffix.join('')}`;
}

// ---------------------------------------------------------------------------
// The record of a session (meta.json)
// ---------------------------------------------------------------------------

// Every provider in the registry, so argv, MCP and YAML reject a typo alike.
export const ProviderNameSchema = z.enum(['claude', 'codex', 'gemini', 'opencode', 'agy']);

export const SessionSchema = z.object({
  name: SessionNameSchema,
  cwd: z.string(),
  // model is provider-agnostic; each provider has its own model names, so we
  // cannot constrain to a Claude-only enum here.
  model: z.string().optional(),
  provider: ProviderNameSchema.default('claude'),
  // The binary run in place of the provider's own. A CLI that keeps its transcripts
  // to itself is asked for them by this one (umbel#228).
  bin: z.string().optional(),
  // As asked for at the spawn, so `-p` can tell whether a session is the one its
  // caller describes.
  allowedTools: z.string().optional(),
  permissionMode: z.string().optional(),
  unattended: z.boolean().default(false),
  anonymous: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  // The repository the worker runs in, as the top-level of its MAIN working
  // tree: every linked worktree of one repository records the same path, so a
  // listing can tell two conductors' sessions apart (umbel#65). null outside a
  // git repository, and for a session spawned before umbel recorded it.
  repo: z.string().nullable().default(null),
  // The cwd's HEAD at spawn, full object id: the base status measures the
  // worker's commits and diff stat against (umbel#153). null outside a git
  // repository, in a repository with no commit yet, and for a session spawned
  // before umbel recorded it.
  baseHead: z.string().nullable().default(null),
  // Effective custom Anthropic-compatible endpoint (ANTHROPIC_BASE_URL) the
  // worker was launched with, or null. Non-secret routing info surfaced by
  // status so callers can confirm routing without a printenv round-trip.
  baseUrl: z.string().nullable().default(null),
  // The one directory a read-only worker is given to write in (umbel#92), or null
  // for a worker that may write anywhere.
  scratch: z.string().nullable().default(null),
  // Started without the person's own instructions, memory and tools (umbel#210).
  clean: z.boolean().default(false),
  // The events file the worker's hooks touch when a submitted prompt starts a
  // turn, as launched (umbel#116, #121). send checks the signal the worker was
  // spawned with: one spawned by an older umbel has no such hook, and checking
  // it for one would fail every send to a healthy worker.
  turnStartEvent: z.literal('turn-start').optional(),
});

export type Session = z.infer<typeof SessionSchema>;

// ---------------------------------------------------------------------------
// How a worker went (events/dead, events/exit)
// ---------------------------------------------------------------------------

// Written once, when a worker is found gone: the post-mortem outlives both the
// process and the pane it died in. The exit status is absent when tmux recorded
// none — a process killed by a signal has no status — and the snapshot is the
// pane's final screen, which names the signal itself. `by` names umbel's own
// hand: absent, the worker ended on its own and `wait` found it.
export const DeadEventSchema = z.object({
  at: z.number().int().nonnegative(),
  by: z.literal('kill').optional(),
  exitCode: z.number().int().optional(),
  paneSnapshot: z.string().optional(),
});

export type DeadEvent = z.infer<typeof DeadEventSchema>;

// Written by umbel's launch wrapper at the moment the worker's process ends:
// the status it exited with, or the signal that ended it, by name (`SIGTERM`).
// umbel's own record, so no tmux build decides whether a death has a cause.
export const ExitRecordSchema = z.union([
  z.object({ exitCode: z.number().int() }).strict(),
  z.object({ signal: z.string().regex(/^SIG[A-Z0-9]+$/) }).strict(),
]);

export type ExitRecord = z.infer<typeof ExitRecordSchema>;
