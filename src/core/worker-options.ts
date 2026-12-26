import { z } from 'zod';
import { HostNameSchema } from './host.ts';
import { ProviderNameSchema } from './session.ts';

// A worker env value is either a literal string or a reference to a variable in
// the umbel server's own environment ({fromEnv}). References are resolved at
// spawn time (see core/env.ts), so a secret can be passed by reference and never
// appears in the caller's tool-call transcript.
export const EnvValueSchema = z.union([z.string(), z.object({ fromEnv: z.string() }).strict()]);
export type EnvValue = z.infer<typeof EnvValueSchema>;

// What a caller can ask of a new worker, the same on the command line, over MCP, for
// -p and in a workflow file. A new option goes here and on the spawn's help page, and
// every way to start a worker has it.
export const WorkerOptionsSchema = z.object({
  provider: ProviderNameSchema.optional(),
  // Each provider has model names of its own and checks them at the launch.
  model: z.string().optional(),
  allowedTools: z.string().optional(),
  permissionMode: z.string().optional(),
  // No human present: each provider suppresses its own prompts. Refused for one that
  // cannot, rather than wedging on a prompt later. What keeps it safe is around the
  // worker (a disposable worktree, a gated publish), never the prompt.
  unattended: z.boolean().optional(),
  // The operating system refuses the worker's writes, but for its scratch directory.
  // Refused where it cannot be held to that.
  readOnly: z.boolean().optional(),
  // Without the person's own instructions, memory and tools. Refused for a provider
  // umbel cannot promise it for.
  clean: z.boolean().optional(),
  // Set over what the worker inherits.
  env: z.record(z.string(), EnvValueSchema).optional(),
  // A host added with `umbel host add`, or `local`.
  host: HostNameSchema.optional(),
});

export type WorkerOptions = z.infer<typeof WorkerOptionsSchema>;
