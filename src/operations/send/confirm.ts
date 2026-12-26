import type { Env } from '../../core/env.ts';
import {
  SendNotSubmittedError,
  SendTurnNotStartedError,
  SessionDeadError,
} from '../../core/errors.ts';
import type { AgentProvider } from '../../core/providers/types.ts';
import type { Deps } from '../deps.ts';

// ---------------------------------------------------------------------------
// confirmTaken: the worker took the text that was typed into it
// ---------------------------------------------------------------------------
//
// A TUI can lose what umbel types. codex and claude can miss the submitting
// Enter and leave the prompt in the input box (umbel#77, umbel#121), and a modal
// can swallow the text and the Enter both (umbel#116). A notice can hold the
// prompt back until somebody closes it (umbel#206). A send that reported success
// for any of these left the caller waiting out its whole deadline.

const POLL_MS = 250;
// How long the screen gets to catch up with an Enter before it is believed.
const GRACE_MS = 1500;
// Bounded: an Enter on an idle input line is harmless, but pressing forever into
// a TUI that will never take the prompt is not.
const MAX_EXTRA_ENTERS = 3;
// One notice can follow another.
const MAX_ESCAPES = 3;
// A prompt that has shown no sign of a turn this long after its last Enter
// never reached the input box.
const TURN_START_TIMEOUT_MS = 10_000;

export interface TypedPrompt {
  name: string;
  prompt: string;
  provider: AgentProvider;
  // Whether the CLI has reported that this prompt began a turn. Absent when
  // nothing reports one: a CLI with no such hook, a slash command, an answer.
  // Those are taken once the input box no longer holds the text.
  turnStarted?: () => Promise<boolean>;
}

export async function confirmTaken(
  d: Pick<Deps, 'tmux'>,
  typed: TypedPrompt,
  env: Env,
): Promise<void> {
  const { name, prompt, provider, turnStarted } = typed;
  if (turnStarted === undefined && provider.pendingInput === undefined) return;
  let extraEnters = 0;
  let escapes = 0;
  let enteredAt = Date.now();
  for (;;) {
    await Bun.sleep(POLL_MS);
    if ((await turnStarted?.()) === true) return;
    // After the signal: a turn that began before the worker ended did start.
    await assertAlive(d, name, env);

    const screen = await d.tmux.capturePane(name, 0, env);
    const settled = Date.now() - enteredAt >= GRACE_MS;
    // Settled first: an Escape that meets the turn the last one let in ends it.
    if (settled && escapes < MAX_ESCAPES && provider.noticeMatch?.test(screen) === true) {
      await d.tmux.sendKeys(name, ['Escape'], env);
      escapes += 1;
      enteredAt = Date.now();
      continue;
    }
    const held = provider.pendingInput?.(screen, prompt);
    if (held !== undefined) {
      if (!settled) continue;
      if (extraEnters === MAX_EXTRA_ENTERS) {
        throw new SendNotSubmittedError(name, screen, 1 + extraEnters, held);
      }
      await d.tmux.sendKeys(name, ['Enter'], env);
      extraEnters += 1;
      enteredAt = Date.now();
      continue;
    }
    if (turnStarted === undefined) return;
    if (settled && provider.busyMatch?.test(screen) === true) return;
    if (Date.now() - enteredAt >= TURN_START_TIMEOUT_MS) {
      throw new SendTurnNotStartedError(name, screen, TURN_START_TIMEOUT_MS);
    }
  }
}

// Liveness is the worker's pane, not its session: with remain-on-exit the
// session outlives the worker, and a send to a corpse would silently go nowhere.
export async function assertAlive(d: Pick<Deps, 'tmux'>, name: string, env: Env): Promise<void> {
  const pane = await d.tmux.paneState(name, env);
  if (!pane.exists) throw new SessionDeadError(name, 'tmux session not found');
  if (pane.dead) {
    throw new SessionDeadError(
      name,
      pane.exitCode !== undefined
        ? `worker exited with status ${pane.exitCode}`
        : 'worker exited without a status (killed by a signal)',
    );
  }
}
