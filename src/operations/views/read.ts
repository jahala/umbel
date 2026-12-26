import type { Env } from '../../core/env.ts';
import type { Usage } from '../../core/providers/types.ts';
import type { Deps } from '../deps.ts';
import { defaultDeps } from '../deps.ts';
import { readTranscript } from '../transcript.ts';

// ---------------------------------------------------------------------------
// read: the worker's last answer, and the token usage of its turn
// ---------------------------------------------------------------------------

export interface ReadOpts {
  name: string;
  env?: Env;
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
  const { provider, content } = await readTranscript(session, d, env);
  return { text: provider.parseTranscript(content), usage: provider.extractUsage?.(content) };
}
