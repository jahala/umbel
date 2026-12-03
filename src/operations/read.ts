import { getProvider } from '../core/providers/registry.ts';
import type { Usage } from '../core/providers/types.ts';
import type { Deps } from './deps.ts';
import { defaultDeps } from './deps.ts';
import { resolveTranscriptContent } from './resolve-transcript.ts';

// ---------------------------------------------------------------------------
// read — the worker's last answer, and the token usage of its turn
// ---------------------------------------------------------------------------

export interface ReadOpts {
  name: string;
  env?: Record<string, string | undefined>;
  deps?: Partial<Deps>;
}

export interface ReadResult {
  text: string;
  usage?: Usage;
}

export async function read(opts: ReadOpts): Promise<ReadResult> {
  const d = { ...defaultDeps, ...opts.deps };
  const env = opts.env ?? {};
  const session = await d.fs.readMeta(opts.name, env);
  const provider = getProvider(session.provider);
  const content = await resolveTranscriptContent({
    name: opts.name,
    cwd: session.cwd,
    sinceMs: session.createdAt,
    provider,
    env,
    ...(opts.deps !== undefined ? { deps: opts.deps } : {}),
  });
  const usage = provider.extractUsage?.(content);
  return { text: provider.parseTranscript(content), ...(usage !== undefined ? { usage } : {}) };
}
