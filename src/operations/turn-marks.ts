import type { Env } from '../core/env.ts';
import type { TurnMarks } from '../core/turn.ts';
import type { Deps } from './deps.ts';

// When each event of the worker's turn last happened. core/turn.ts says what
// they mean together.
export async function readTurnMarks(
  name: string,
  d: Pick<Deps, 'fs'>,
  env: Env,
): Promise<TurnMarks> {
  const [sent, turnStart, stop, notification] = await Promise.all([
    d.fs.eventMtime(name, 'sent', env),
    d.fs.eventMtime(name, 'turn-start', env),
    d.fs.eventMtime(name, 'stop', env),
    d.fs.eventMtime(name, 'notification', env),
  ]);
  return { sent, turnStart, stop, notification };
}
