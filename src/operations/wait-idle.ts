import {
  formatIdleMessage,
  type IdleSource,
  matchProviderError,
  stillForMs,
} from '../core/idle.ts';
import { transcriptPath } from './transcript.ts';
import type { WaitResult } from './wait-result.ts';
import type { Worker } from './worker.ts';

const PANE_LINES = 50;

// The idle net. It settles `idle` when no source has moved for idleMs: the pane,
// the events directory (every hook lands there) and the transcript, with a
// claude worker's subagent transcripts, since a subagent can work for minutes
// behind a silent pane. A source umbel cannot find contributes no time, and the
// message names it unresolved. It settles `provider-error` much sooner when the
// pane holds still on the provider's own error line.
export function idleWatch(worker: Worker, idleMs: number): () => Promise<WaitResult | undefined> {
  const { name, provider, d, env } = worker;
  const everyMs = Math.max(250, Math.min(2000, Math.floor(idleMs / 4)));
  // Long enough to tell a dead end from a retry printing on.
  const errorGraceMs = Math.min(idleMs, Math.max(2 * everyMs, 3000));
  // The pane carries no time of its own: its last change is when this wait first
  // saw its current text.
  let lastPane: string | undefined;
  let paneChangedAt = 0;
  let lookAt = 0;
  let inFlight: { key: string; since: string | undefined } | undefined;

  // A model request in flight leaves every source still until the answer
  // arrives, for minutes on a slow model or a large context (umbel#117). A
  // transcript that has not changed cannot have answered, so the answer is kept
  // until the file moves.
  async function awaitingProvider(transcript: string, mtime: number): Promise<boolean> {
    if (provider.requestInFlight === undefined || transcript === '') return false;
    const key = `${transcript}\0${mtime}`;
    if (inFlight?.key !== key) {
      const content = await d.fs.readTextTail(transcript).catch(() => undefined);
      if (content === undefined) return false;
      inFlight = { key, since: provider.requestInFlight(content) };
    }
    return inFlight.since !== undefined;
  }

  return async () => {
    if (Date.now() < lookAt) return undefined;
    lookAt = Date.now() + everyMs;
    let pane: string;
    try {
      pane = await d.tmux.capturePane(name, PANE_LINES, env);
    } catch {
      return undefined;
    }
    const now = Date.now();
    if (pane !== lastPane) {
      lastPane = pane;
      paneChangedAt = now;
    }

    const errorLine = matchProviderError(pane, provider.errorMatch ?? []);
    if (errorLine !== undefined && now - paneChangedAt >= errorGraceMs) {
      return { stopped: false, reason: 'provider-error', message: errorLine, paneSnapshot: pane };
    }

    const transcript = await transcriptPath(name, d, env);
    const subagents = provider.subagentTranscriptDir?.(transcript);
    const found = (mtime: number): IdleSource['lastChangeAt'] => (mtime === 0 ? 'absent' : mtime);
    const [events, answers, helpers] = await Promise.all([
      d.fs.newestMtime(d.fs.eventsDir(name, env)),
      transcript === '' ? 0 : d.fs.newestMtime(transcript),
      transcript === '' || subagents === undefined ? 0 : d.fs.newestMtime(subagents),
    ]);
    const sources: IdleSource[] = [
      { name: 'pane', lastChangeAt: paneChangedAt },
      { name: 'events', lastChangeAt: found(events) },
      { name: 'transcript', lastChangeAt: transcript === '' ? 'unresolved' : found(answers) },
    ];
    if (subagents !== undefined) {
      const lastChangeAt = transcript === '' ? 'unresolved' : found(helpers);
      sources.push({ name: 'subagents', lastChangeAt });
    }
    if ((stillForMs(sources, now) ?? 0) < idleMs) return undefined;
    if (await awaitingProvider(transcript, answers)) return undefined;
    return {
      stopped: false,
      reason: 'idle',
      message: formatIdleMessage(sources, now),
      paneSnapshot: pane === '' ? undefined : pane,
    };
  };
}
