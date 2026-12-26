import type { Env } from '../../core/env.ts';
import { SessionNotFoundError } from '../../core/errors.ts';
import type { AgentProvider } from '../../core/providers/types.ts';
import type { Session } from '../../core/session.ts';
import type { Deps } from '../deps.ts';

// One worker a verb is watching, with what it takes to look at it.
export interface Worker {
  name: string;
  session: Session;
  provider: AgentProvider;
  d: Deps;
  env: Env;
}

export const SNAPSHOT_LINES = 30;

// The pane as it stands, or nothing when tmux cannot show it.
export async function snapshot(worker: Worker): Promise<string | undefined> {
  const { name, d, env } = worker;
  const pane = await d.tmux.capturePane(name, SNAPSHOT_LINES, env).catch(() => '');
  return pane === '' ? undefined : pane;
}

// Whether the name still belongs to the worker it did when the verb began. A
// record that is there and cannot be read this once says nothing against it.
export async function isSameWorker({ name, session, d, env }: Worker): Promise<boolean> {
  return await d.fs.readMeta(name, env).then(
    (now) => now.createdAt === session.createdAt,
    (err) => !(err instanceof SessionNotFoundError),
  );
}
