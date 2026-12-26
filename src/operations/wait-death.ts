import { type DeathCause, describeDeath } from '../core/death.ts';
import { readDeathCause } from './death-record.ts';
import type { WaitResult } from './wait-result.ts';
import { SNAPSHOT_LINES, snapshot, type Worker } from './worker.ts';

// How often a wait keeps a view of the living worker's pane. A death reads the
// last one when the session went with the worker, and so does the deadline when
// tmux stops answering.
const PANE_EVERY_MS = 2000;
// How long a dead pane may go unrecorded before the death is read as such: the
// launch wrapper's record and tmux's own status both land moments after the
// process is gone (umbel#89).
const RECORD_SETTLE_MS = 1000;
const RECORD_POLL_MS = 100;

export interface DeathWatch {
  // Undefined while the worker lives. Otherwise what writes the death down and
  // reports it, once the caller has made sure the worker did not finish first.
  look(): Promise<(() => Promise<WaitResult>) | undefined>;
  // The last pane seen while the worker was alive.
  lastPane(): string | undefined;
  // For a worker whose name is no longer its own. What the state directory and
  // tmux hold under it now is another's, or nothing.
  gone(): WaitResult;
}

// A worker can crash without firing its stop hook, and then nothing the wait
// watches would ever move. remain-on-exit keeps the session standing after the
// worker is gone, so the pane is what is asked.
export function deathWatch(worker: Worker): DeathWatch {
  const { name, d, env } = worker;
  let lastPane: string | undefined;
  let lastPaneAt = 0;

  // The cause of death, or undefined while the worker is alive. A probe that
  // fails says nothing, so the worker is taken to be alive.
  async function causeOfDeath(): Promise<DeathCause | undefined> {
    const recordedBy = Date.now() + RECORD_SETTLE_MS;
    for (;;) {
      const pane = await d.tmux.paneState(name, env);
      if (pane.exists && !pane.dead) return undefined;
      const cause = await readDeathCause(d, name, pane, env);
      const recorded = cause.exitCode !== undefined || cause.signal !== undefined;
      if (!pane.exists || recorded || Date.now() >= recordedBy) return cause;
      await Bun.sleep(RECORD_POLL_MS);
    }
  }

  async function report(cause: DeathCause): Promise<WaitResult> {
    const evidence = {
      exitCode: cause.exitCode,
      paneSnapshot: (await snapshot(worker)) ?? lastPane,
    };
    // Written down so a post-mortem needs only the session directory. The result
    // carries the same, so an unwritable state directory costs only the record.
    await d.fs.writeDead(name, { at: Date.now(), ...evidence }, env).catch(() => undefined);
    return { stopped: false, reason: 'dead', message: describeDeath(cause), ...evidence };
  }

  return {
    lastPane: () => lastPane,
    gone: () => ({
      stopped: false,
      reason: 'dead',
      message: 'it was ended, and its record was deleted or replaced by another worker of its name',
      paneSnapshot: lastPane,
    }),
    async look() {
      let cause: DeathCause | undefined;
      try {
        cause = await causeOfDeath();
      } catch {
        // Not a proof of death.
      }
      if (cause !== undefined) {
        const died = cause;
        return () => report(died);
      }
      if (Date.now() - lastPaneAt >= PANE_EVERY_MS) {
        lastPaneAt = Date.now();
        lastPane = await d.tmux.capturePane(name, SNAPSHOT_LINES, env).catch(() => lastPane);
      }
      return undefined;
    },
  };
}
