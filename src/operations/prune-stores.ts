import type { Env } from '../core/env.ts';
import { PROVIDERS } from '../core/providers/registry.ts';
import type { AgentProvider } from '../core/providers/types.ts';
import type { Deps } from './deps.ts';
import { runProviderCommand } from './provider-command.ts';

// What grows beside the sessions: the runs `umbel run` keeps, and the transcripts
// of a provider whose home umbel made (codex).

const DELETE_TIMEOUT_MS = 60_000;

export interface PrunedTranscript {
  provider: string;
  id: string;
  bytes: number;
}

// Workflow runs that are over, and have been for the grace period. A run that
// was killed never wrote its end, so its process says whether it goes on.
export async function pruneRuns(
  d: Deps,
  env: Env,
  opts: { cutoff: number | undefined; dryRun: boolean },
): Promise<string[]> {
  const removed: string[] = [];
  for (const { runId, status, pid, writtenAt } of await d.fs.listRuns(env)) {
    if (status === 'running' && d.procs.isRunning(pid)) continue;
    if (opts.cutoff !== undefined && writtenAt > opts.cutoff) continue;
    if (!opts.dryRun) await d.fs.rmRun(runId, env);
    removed.push(runId);
  }
  return removed;
}

// Transcripts nothing has written to since the cutoff and no session record
// names. They hold whole conversations, and one that is gone cannot be asked
// for again, so a caller names their age. The provider's own command removes
// each, since its databases hold a part of the session too.
export async function pruneTranscripts(
  d: Deps,
  env: Env,
  opts: { cutoff: number; dryRun: boolean; bin?: string; gone: readonly string[] },
): Promise<PrunedTranscript[]> {
  const named = await recordedTranscripts(d, env, opts.gone);
  const removed: PrunedTranscript[] = [];
  for (const provider of Object.values(PROVIDERS)) {
    const store = provider.transcriptStore;
    if (store === undefined) continue;
    const stateDir = d.fs.stateDir(env);
    for (const { path, bytes, writtenAt } of await d.fs.filesUnder(store.dir(stateDir))) {
      const id = store.sessionId(path);
      if (id === undefined || writtenAt > opts.cutoff || named.has(id)) continue;
      if (!opts.dryRun)
        await remove(d, provider, store.remove(opts.bin ?? provider.name, id), store.env(stateDir));
      removed.push({ provider: provider.name, id, bytes });
    }
  }
  return removed;
}

async function remove(
  d: Deps,
  provider: AgentProvider,
  argv: readonly string[],
  env: Record<string, string>,
): Promise<void> {
  await runProviderCommand(d, provider, argv, {
    env: { ...(process.env as Record<string, string>), ...env },
    timeoutMs: DELETE_TIMEOUT_MS,
  });
}

// The provider's session ids that umbel's own records still lead to.
async function recordedTranscripts(
  d: Deps,
  env: Env,
  gone: readonly string[],
): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  for (const name of await d.fs.listSessionNames(env)) {
    if (gone.includes(name)) continue;
    const path = (await d.fs.readEvent(name, 'transcript-path', env)).trim();
    for (const { transcriptStore } of Object.values(PROVIDERS)) {
      const id = transcriptStore?.sessionId(path);
      if (id !== undefined) ids.add(id);
    }
  }
  return ids;
}
