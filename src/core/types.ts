import { z } from 'zod';
import { HostNameSchema } from './host.ts';
import { WaitConditionSchema } from './wait.ts';

// ---------------------------------------------------------------------------
// Branded session name
// ---------------------------------------------------------------------------

export const SessionNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
  .brand<'SessionName'>();

// ---------------------------------------------------------------------------
// Provider name
// ---------------------------------------------------------------------------

// Every provider in the registry, so argv, MCP and YAML reject a typo alike.
export const ProviderNameSchema = z.enum(['claude', 'codex', 'gemini', 'opencode', 'agy']);

// ---------------------------------------------------------------------------
// Session (persisted as meta.json)
// ---------------------------------------------------------------------------

export const SessionSchema = z.object({
  name: SessionNameSchema,
  cwd: z.string(),
  // model is provider-agnostic; each provider has its own model names, so we
  // cannot constrain to a Claude-only enum here.
  model: z.string().optional(),
  provider: ProviderNameSchema.default('claude'),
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
// DeadEvent (persisted as events/dead)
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

// ---------------------------------------------------------------------------
// ExitRecord (persisted as events/exit)
// ---------------------------------------------------------------------------

// Written by umbel's launch wrapper at the moment the worker's process ends:
// the status it exited with, or the signal that ended it, by name (`SIGTERM`).
// umbel's own record, so no tmux build decides whether a death has a cause.
export const ExitRecordSchema = z.union([
  z.object({ exitCode: z.number().int() }).strict(),
  z.object({ signal: z.string().regex(/^SIG[A-Z0-9]+$/) }).strict(),
]);

export type ExitRecord = z.infer<typeof ExitRecordSchema>;

// ---------------------------------------------------------------------------
// WorkflowRun (persisted as workflows/<run>/status.json)
// ---------------------------------------------------------------------------

// `pid` is the umbel that runs it: one that was killed leaves `running` behind.
export const WorkflowRunSchema = z.object({
  runId: z.string(),
  status: z.enum(['running', 'completed', 'failed']),
  pid: z.number().int().positive(),
});

export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;

// ---------------------------------------------------------------------------
// Worker env value — literal or {fromEnv} reference
// ---------------------------------------------------------------------------

// A worker env value is either a literal string or a reference to a variable in
// the umbel server's own environment ({fromEnv}). References are resolved at
// spawn time (see core/env.ts), so a secret can be passed by reference and never
// appears in the caller's tool-call transcript.
export const EnvValueSchema = z.union([z.string(), z.object({ fromEnv: z.string() }).strict()]);
export type EnvValue = z.infer<typeof EnvValueSchema>;

// ---------------------------------------------------------------------------
// Workflow types
// ---------------------------------------------------------------------------

export const WorkerSpecSchema = z
  .object({
    cwd: z.string(),
    // model is provider-agnostic free-form string; provider validates its own
    // model names at launch time.
    model: z.string().optional(),
    provider: ProviderNameSchema.optional(),
    allowedTools: z.string().optional(),
    permissionMode: z.string().optional(),
    // No human present: each provider suppresses its own prompts. Safety is the
    // surrounding architecture (disposable worktree, gated publish), not the prompt.
    unattended: z.boolean().optional(),
    // The operating system refuses the worker's writes to the repository.
    readOnly: z.boolean().optional(),
    // Without the person's own instructions, memory and tools.
    clean: z.boolean().optional(),
    // Per-worker environment overrides, merged over the inherited environment.
    // Values may be literals or {fromEnv} references (resolved at spawn time).
    env: z.record(z.string(), EnvValueSchema).optional(),
    // Where the worker runs: a host added with `umbel host add`, or `local`.
    host: HostNameSchema.optional(),
  })
  .strict();

const OutputSpecSchema = z.union([
  z.string().startsWith('file:'),
  z.literal('assistant_last_message'),
]);

const WorkflowStepSchema = z
  .object({
    run: SessionNameSchema,
    prompt: z.string(),
    wait: WaitConditionSchema.optional(),
    outputs: z.record(z.string(), OutputSpecSchema).optional(),
    needs: z.array(SessionNameSchema).optional(),
  })
  .strict();

export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

// Every name a step uses must exist, and each worker takes one step, since the
// step's outputs are read by the worker's name.
export const WorkflowSpecSchema = z
  .object({
    workers: z.record(SessionNameSchema, WorkerSpecSchema),
    steps: z.array(WorkflowStepSchema).min(1),
  })
  .strict()
  .superRefine(({ workers, steps }, ctx) => {
    const names = steps.map((step) => step.run);
    for (const [i, step] of steps.entries()) {
      const refuse = (message: string): void =>
        ctx.addIssue({ code: 'custom', path: ['steps', i], message });
      if (!Object.hasOwn(workers, step.run)) refuse(`no worker named '${step.run}'`);
      if (names.indexOf(step.run) !== i) refuse(`worker '${step.run}' already has a step`);
      for (const need of step.needs ?? []) {
        if (!names.includes(need)) refuse(`needs '${need}', which is not a step`);
      }
    }
  });

export type WorkflowSpec = z.infer<typeof WorkflowSpecSchema>;
