import { z } from 'zod';
import { parseDuration } from '../core/duration.ts';
import { UmbelUsageError } from '../core/errors.ts';
import { HostNameSchema } from '../core/host.ts';
import { EnvValueSchema, ProviderNameSchema, SessionNameSchema } from '../core/types.ts';
import { PatternSchema, type WaitCondition } from '../core/wait.ts';
import type { KillManyOpts } from '../operations/kill.ts';
import type { PruneOpts } from '../operations/prune.ts';
import type { SpawnOpts } from '../operations/spawn.ts';
import type { PModeOpts } from './p.ts';

// ---------------------------------------------------------------------------
// VerbSchemas: what every verb takes, for the CLI and MCP alike
// ---------------------------------------------------------------------------
//
// Every one is strict: a misspelt field is refused, since a call that drops it
// can do far more than was asked (`kill` with `name` for `names` took a whole
// repository's workers, umbel#181).

// The listing filter, shared by status with no name and ls. Off by default: a
// fleet listing is what a caller asks for, and tombstones are the archive.
const ListFilterShape = z.object({
  all: z.boolean().default(false),
  // Only sessions of this repository. Any path inside it resolves to the
  // repository's main worktree, so a linked worktree works as the argument
  // (umbel#65).
  repo: z.string().optional(),
});

// The cleanup selectors kill and prune share: one or more names, or a selector
// over recorded sessions, and never both (umbel#94, umbel#170). kill takes it
// for live sessions, prune for dead ones, so a selector means the same thing
// wherever a conductor learned it.
const CleanupSelectorShape = z.object({
  // Names take exactly those sessions. A selector takes the sessions it
  // matches, and the two forms cannot be mixed.
  names: z.array(SessionNameSchema).default([]),
  // Sessions whose name starts with this.
  prefix: z.string().min(1).optional(),
  // Sessions of this repository (umbel#65 resolves the main worktree).
  repo: z.string().min(1).optional(),
  // Report the targets and take nothing.
  dryRun: z.boolean().default(false),
});

const verb = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

export const VerbSchemas = {
  spawn: verb({
    name: SessionNameSchema.optional(),
    cwd: z.string().default('.'),
    provider: ProviderNameSchema.optional(),
    model: z.string().optional(),
    allowedTools: z.string().optional(),
    permissionMode: z.string().optional(),
    // No human present: each provider suppresses its own prompts. Refused at
    // spawn for a provider that cannot, rather than wedging on a prompt later.
    unattended: z.boolean().optional(),
    // The operating system refuses the worker's writes, but for its scratch
    // directory. Refused at spawn where it cannot be held to that.
    readOnly: z.boolean().optional(),
    // Without the person's own instructions, memory and tools. Refused at spawn for
    // a provider umbel cannot promise it for.
    clean: z.boolean().optional(),
    // Per-worker environment overrides, merged over what the worker inherits.
    // Values may be literals or {fromEnv} references (resolved at spawn time).
    env: z.record(z.string(), EnvValueSchema).optional(),
    // Where the worker runs: a host added with `umbel host add`, or `local`.
    host: HostNameSchema.optional(),
  }),
  send: verb({
    name: SessionNameSchema,
    prompt: z.string(),
  }),
  wait: verb({
    name: SessionNameSchema,
    until: z.enum(['stop', 'file', 'pattern']).default('stop'),
    file: z.string().min(1).optional(),
    pattern: PatternSchema.optional(),
    timeout: z.string().optional(),
    // Opt-in idle net: settle 'idle' if the pane shows no change for this long.
    idleTimeout: z.string().optional(),
    // Stop-mtime baseline from a prior umbel_send call, which ties the wait to
    // that prompt even when another caller prompts the same worker. Without it
    // the wait is for the turn that is open.
    sinceMtime: z.number().optional(),
  }),
  status: verb({
    name: SessionNameSchema.optional(),
    ...ListFilterShape.shape,
  }),
  ls: ListFilterShape.strict(),
  kill: CleanupSelectorShape.extend({
    purge: z.boolean().default(false),
  }).strict(),
  prune: CleanupSelectorShape.extend({
    // Grace period for a tombstone, e.g. '24h'. Omitted, every dead session
    // is swept.
    olderThan: z.string().optional(),
    // Old codex transcripts too. They hold whole conversations, so they go only
    // when asked for, and only by age.
    transcripts: z.boolean().default(false),
  }).strict(),
  attach: verb({
    name: SessionNameSchema,
  }),
  read: verb({
    name: SessionNameSchema,
    head: z.number().int().nonnegative().optional(),
    tail: z.number().int().nonnegative().optional(),
    section: z.string().optional(),
    full: z.boolean().optional(),
  }),
  actions: verb({
    name: SessionNameSchema,
  }),
  diff: verb({
    name: SessionNameSchema,
    from: z.number().int().optional(),
    to: z.number().int().optional(),
  }),
  capture: verb({
    name: SessionNameSchema,
    lines: z.number().int().positive().default(100),
  }),
  logs: verb({
    name: SessionNameSchema,
    follow: z.boolean().default(false),
  }),
  run: verb({
    file: z.string(),
  }),
  mcp: verb({}),
  // One JSON value on stdin, the same one on stdout without its secrets. For the
  // hooks umbel gives a worker's CLI. CLI only.
  redact: verb({}),
  // The hosts a worker can run on. CLI only: a caller names a host it was
  // told about, and an unknown name is refused with the list.
  host: verb({
    action: z.enum(['add', 'ls', 'rm']),
    name: HostNameSchema.optional(),
    command: z.array(z.string().min(1)).optional(),
  }),
} as const;

// What the MCP tool umbel_read takes: one of five views of a worker, with the
// fields of the verb behind that view. One tool, since every tool costs every
// connected agent context before anyone speaks (umbel#85).
export const ReadToolSchema = VerbSchemas.read
  .extend({
    ...VerbSchemas.diff.shape,
    lines: VerbSchemas.capture.shape.lines.unwrap().optional(),
    view: z.enum(['answer', 'actions', 'diff', 'screen', 'log']).default('answer'),
  })
  .strict();

// What `umbel -p` takes: a spawn's options, the prompt, and how to answer.
export const PModeSchema = VerbSchemas.spawn
  .extend({
    prompt: z.string().optional(),
    resume: SessionNameSchema.optional(),
    // Compared with the session's own when it continues one, so "not given" must
    // stay apart from ".".
    cwd: z.string().optional(),
    outputFormat: z.enum(['text', 'json']).default('text'),
    timeout: z.string().optional(),
  })
  .strict();

export type VerbName = keyof typeof VerbSchemas;
export type VerbArgs<V extends VerbName> = z.infer<(typeof VerbSchemas)[V]>;

// ---------------------------------------------------------------------------
// The request behind a verb, from the fields a face takes
// ---------------------------------------------------------------------------
//
// PURE. Both faces turn their arguments into an operation's options here, so a
// flag and a tool argument ask for the same thing. umbel_wait once took until,
// file, pattern and timeout in its schema and passed none of them on, and a wait
// asked for 120s ran to the 30-minute default (umbel#98).

export function spawnRequest(args: Omit<VerbArgs<'spawn'>, 'host'>): SpawnOpts {
  const { env, cwd, ...rest } = args;
  return { ...rest, cwd: cwd === '.' ? process.cwd() : cwd, workerEnv: env };
}

export function pModeRequest(
  args: z.infer<typeof PModeSchema>,
  prompt: string,
): Omit<PModeOpts, 'env' | 'bin'> {
  const { outputFormat: _, timeout, env, prompt: __, ...rest } = args;
  return { ...rest, prompt, workerEnv: env, timeoutMs: duration(timeout) };
}

export interface WaitRequest {
  condition: WaitCondition;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  sinceMtime?: number;
}

export function waitRequest(args: VerbArgs<'wait'>): WaitRequest {
  return {
    condition: waitedCondition(args),
    timeoutMs: duration(args.timeout),
    idleTimeoutMs: duration(args.idleTimeout),
    sinceMtime: args.sinceMtime,
  };
}

function waitedCondition({ until, file, pattern }: VerbArgs<'wait'>): WaitCondition {
  for (const [kind, given] of Object.entries({ file, pattern })) {
    if (given !== undefined && until !== kind) {
      throw new UmbelUsageError(
        `wait: a ${kind} was given, but until=${until} does not watch it. ` +
          `Add --until ${kind} on the CLI, until: "${kind}" over MCP.`,
      );
    }
  }
  if (until === 'stop') return 'stop';
  if (until === 'file') {
    if (file !== undefined) return { file };
    throw new UmbelUsageError(
      'wait: until=file needs the file to watch: --file PATH on the CLI, file over MCP.',
    );
  }
  if (pattern !== undefined) return { pattern };
  throw new UmbelUsageError(
    'wait: until=pattern needs the pattern to match: --pattern REGEX on the CLI, pattern over MCP.',
  );
}

export function killRequest(args: VerbArgs<'kill'>): KillManyOpts {
  return { ...args };
}

export function pruneRequest(args: VerbArgs<'prune'>): PruneOpts {
  const { olderThan, ...rest } = args;
  return { ...rest, olderThanMs: duration(olderThan) };
}

const duration = (text: string | undefined): number | undefined =>
  text === undefined ? undefined : parseDuration(text);
