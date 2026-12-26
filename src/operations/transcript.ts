import type { Env } from '../core/env.ts';
import { NoTranscriptError } from '../core/errors.ts';
import { getProvider } from '../core/providers/registry.ts';
import type { AgentProvider } from '../core/providers/types.ts';
import type { Session } from '../core/session.ts';
import { turnOpen } from '../core/turn.ts';
import type { Deps } from './deps.ts';
import { runProviderCommand } from './provider-command.ts';
import { readTurnMarks } from './turn-marks.ts';

// ---------------------------------------------------------------------------
// The worker's transcript: the one place an answer is read from
// ---------------------------------------------------------------------------
//
// A worker's hooks name its transcript in events/transcript-path: its start
// event first, then every stop, so a /clear or /new that continues in another
// file is followed (umbel#141). Workers in one directory share a claude project
// folder, and every codex worker shares one CODEX_HOME, so a file found by age
// or by cwd can be another worker's. umbel only reads the path the worker's own
// hook gave. A provider that keeps no file (opencode) is asked to export the
// session its hook named in events/session-id.

// A stop can land before the turn's final message does: claude fires its Stop
// hook first and writes the closing text 200-400ms later (umbel#86). A read
// taken within this window of the stop polls until the provider sees the turn
// end. Past the window, or with no stop at all, it reads once, so a read taken
// mid-turn is never held.
export const TURN_END_SETTLE_MS = 5000;
const POLL_MS = 100;
const EXPORT_TIMEOUT_MS = 30_000;
// How long a read waits for the file of a turn that has begun: the CLI names it
// at launch and creates it with the first prompt.
const FILE_APPEARS_MS = 5000;

// The path of the worker's transcript, '' when no hook has named one.
export async function transcriptPath(name: string, d: Pick<Deps, 'fs'>, env: Env): Promise<string> {
  return (await d.fs.readEvent(name, 'transcript-path', env)).trim();
}

// The transcript as it stands, undefined while there is none.
export async function readOnce(
  session: Session,
  provider: AgentProvider,
  d: Pick<Deps, 'fs' | 'exec'>,
  env: Env,
): Promise<string | undefined> {
  if (provider.exportTranscript !== undefined) {
    const id = (await d.fs.readEvent(session.name, 'session-id', env)).trim();
    if (id === '') return undefined;
    const asking = provider.exportTranscript(session.bin ?? provider.name, id);
    return await runProviderCommand(d, provider, asking, {
      cwd: session.cwd,
      timeoutMs: EXPORT_TIMEOUT_MS,
    });
  }
  const path = await transcriptPath(session.name, d, env);
  return path === '' ? undefined : await d.fs.readTextFile(path);
}

export interface Transcript {
  provider: AgentProvider;
  content: string;
  // False when the settle window closed before the turn's final message landed:
  // the content is the transcript as it stood, and may end before the answer.
  ended: boolean;
}

// The transcript, once the gap between a recent stop and the turn's final
// message has passed. Throws NoTranscriptError when the worker has none.
export async function readTranscript(
  session: Session,
  d: Pick<Deps, 'fs' | 'exec'>,
  env: Env,
): Promise<Transcript> {
  const provider = getProvider(session.provider);
  const marks = await readTurnMarks(session.name, d, env);
  const open = turnOpen(marks);
  const appearsBy = open ? Date.now() + FILE_APPEARS_MS : 0;
  const endsBy = open ? 0 : marks.stop + TURN_END_SETTLE_MS;
  const hasEnded = (content: string): boolean => provider.turnEnded?.(content) ?? true;
  for (;;) {
    const content = await readOnce(session, provider, d, env);
    if (content !== undefined) {
      const ended = hasEnded(content);
      if (ended || Date.now() >= endsBy) return { provider, content, ended };
    } else if (Date.now() >= Math.max(appearsBy, endsBy)) {
      throw new NoTranscriptError(session.name);
    }
    await Bun.sleep(POLL_MS);
  }
}
