import type { Env } from '../../core/env.ts';
import type { Deps } from '../deps.ts';
import { defaultDeps } from '../deps.ts';

// ---------------------------------------------------------------------------
// logs — the session's event log, one line per hook fire
// ---------------------------------------------------------------------------

export interface LogsOpts {
  name: string;
  env?: Env;
  deps?: Partial<Deps>;
}

// A session whose hooks have not fired yet has no log, which reads as empty.
export async function logs(opts: LogsOpts): Promise<string> {
  const d = { ...defaultDeps, ...opts.deps };
  await d.fs.readMeta(opts.name, opts.env);
  return await d.fs.readEvent(opts.name, 'log', opts.env);
}
