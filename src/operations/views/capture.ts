import type { Env } from '../../core/env.ts';
import type { Deps } from '../deps.ts';
import { defaultDeps } from '../deps.ts';

// ---------------------------------------------------------------------------
// capture — the session's last screen, from the pane or from its record
// ---------------------------------------------------------------------------

export interface CaptureOpts {
  name: string;
  // The last lines that hold anything: a screen's blank foot is not counted.
  lines?: number;
  env?: Env;
  deps?: Partial<Deps>;
}

export interface CaptureResult {
  text: string;
  // Where the screen came from: the pane still standing, or events/dead —
  // written when the session was torn down. The caller says which, because a
  // record is a moment in the past and a pane is now.
  source: 'pane' | 'dead';
}

const DEFAULT_LINES = 100;

// remain-on-exit keeps the pane after the worker's process exits, so a dead
// worker is still read from tmux. Once the session itself is gone — killed, or
// swept — the tombstone is what is left of the last screen. Without a record,
// tmux's own error stands: nothing is invented to fill the gap.
export async function capture(opts: CaptureOpts): Promise<CaptureResult> {
  const d = { ...defaultDeps, ...opts.deps };
  const env = opts.env ?? {};

  const last = (screen: string): string => {
    const lines = screen.trimEnd().split('\n');
    return `${lines.slice(-(opts.lines ?? DEFAULT_LINES)).join('\n')}\n`;
  };

  try {
    const screen = await d.tmux.capturePane(opts.name, opts.lines ?? DEFAULT_LINES, env);
    return { text: last(screen), source: 'pane' };
  } catch (err) {
    const dead = await d.fs.readDead(opts.name, env);
    if (dead?.paneSnapshot === undefined || dead.paneSnapshot === '') throw err;
    return { text: last(dead.paneSnapshot), source: 'dead' };
  }
}
