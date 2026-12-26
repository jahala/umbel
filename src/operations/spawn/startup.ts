import type { Env } from '../../core/env.ts';
import type { AgentProvider } from '../../core/providers/types.ts';
import { matchedLine, nextStartupDialog, type StartupDialog } from '../../core/startup-dialogs.ts';
import type { Deps } from '../deps.ts';

const POLL_MS = 150;
// A CLI that names its ready screen is waited for until it shows, which on a
// loaded machine takes far longer than the usual two seconds. One that names
// none is watched for its dialogs this long and no longer.
const READY_TIMEOUT_MS = 30_000;
const DIALOGS_TIMEOUT_MS = 8000;
// How long the TUI gets to paint what follows a dialog it was just answered on.
const KEY_SETTLE_MS = 300;
// A dialog still on the pane after its keys were sent swallowed them: the TUI
// had rendered but was not yet reading input. The keys are sent again, a few
// times only, since more would be typing into a live agent.
const MAX_DIALOG_ATTEMPTS = 3;

export type StartupScreens = Pick<
  AgentProvider,
  'startupDialogs' | 'readyMatch' | 'readyEvent' | 'readySettleMs' | 'signInMatch' | 'signInCause'
>;

// The line of the CLI's sign-in screen, and the cause it shows beside it.
export interface SignInScreen {
  line: string;
  cause: string | undefined;
}

// Watches a starting CLI and answers the dialogs a person would (workspace
// trust, hook review), until its main screen is up. The dialogs come in their
// declared order: a later one paints only once the earlier is gone. Returns the
// sign-in screen when the CLI opened on that instead, since only a person gets
// past it (umbel#105). A CLI that never shows its ready screen is left as it is;
// spawn then checks that it lives.
export async function watchStartup(
  d: Pick<Deps, 'tmux' | 'fs'>,
  name: string,
  screens: StartupScreens,
  env: Env = {},
  readyTimeoutMs = READY_TIMEOUT_MS,
): Promise<SignInScreen | undefined> {
  const {
    startupDialogs: dialogs = [],
    readyMatch,
    readyEvent,
    readySettleMs,
    signInMatch,
  } = screens;
  if (dialogs.length === 0 && readyMatch === undefined && signInMatch === undefined)
    return undefined;
  const deadline = Date.now() + (readyMatch === undefined ? DIALOGS_TIMEOUT_MS : readyTimeoutMs);
  const dialogsAnswered = dialogAnswers(dialogs);
  const takesPrompts = async (): Promise<boolean> =>
    readyEvent === undefined || (await d.fs.eventMtime(name, readyEvent, env)) > 0;
  // The ready screen and when it was first seen unchanged. Any change, a dialog,
  // or losing the ready line starts the count again.
  let settling: { screen: string; since: number } | undefined;

  while (Date.now() < deadline) {
    // The screen alone. A dialog answered a moment ago stays in scrollback, and
    // matched there it gets answered again on whatever comes next: the update
    // dialog's Down landed on codex's trust dialog as "No, quit" (umbel#112).
    const [screen, pane] = await Promise.all([
      d.tmux.capturePane(name, 0, env).catch(() => undefined),
      d.tmux.paneState(name, env).catch(() => undefined),
    ]);
    // A worker that has gone is for spawn's own check to read. A tmux that did not
    // answer this once says nothing about the worker, so the watch goes on.
    if (pane?.exists === false) return undefined;
    if (screen === undefined) {
      await Bun.sleep(POLL_MS);
      continue;
    }

    // Before readiness, and before a death: a CLI can print the screen and leave.
    const signIn = matchedLine(screen, signInMatch);
    if (signIn !== undefined) return { line: signIn, cause: screens.signInCause?.(screen) };

    // A worker that died on startup keeps its pane, and the loop would go on
    // typing at a corpse. spawn's own check reads the exit status.
    if (pane?.dead === true) return undefined;

    const keys = dialogsAnswered.next(screen);
    if (keys !== undefined) {
      await d.tmux.sendKeys(name, keys, env).catch(() => undefined);
      settling = undefined;
      await Bun.sleep(KEY_SETTLE_MS);
      continue;
    }

    if (readyMatch === undefined) {
      // A CLI with a sign-in screen is watched to the deadline, since the screen
      // can paint on a pane that has held still for a while (umbel#166).
      if (dialogsAnswered.all() && signInMatch === undefined) return undefined;
    } else if (!readyMatch.test(screen)) {
      settling = undefined;
    } else {
      if (settling?.screen !== screen) settling = { screen, since: Date.now() };
      if (Date.now() - settling.since >= (readySettleMs ?? 0) && (await takesPrompts()))
        return undefined;
    }
    await Bun.sleep(POLL_MS);
  }
  return undefined;
}

// PURE but for its own count. The keys for the dialog on the screen, until each
// dialog has had as many tries as it gets.
function dialogAnswers(dialogs: readonly StartupDialog[]): {
  next: (screen: string) => readonly string[] | undefined;
  all: () => boolean;
} {
  const attempts = new Map<number, number>();
  const exhausted = new Set<number>();
  return {
    next(screen) {
      const at = nextStartupDialog(screen, dialogs, exhausted);
      if (at === null) return undefined;
      const sent = (attempts.get(at) ?? 0) + 1;
      attempts.set(at, sent);
      if (sent >= MAX_DIALOG_ATTEMPTS) exhausted.add(at);
      return dialogs[at]?.keys;
    },
    all: () => attempts.size >= dialogs.length,
  };
}
