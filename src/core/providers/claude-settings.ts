import type { LaunchOptions } from './types.ts';

// Pure: builds a JSON string and touches nothing. It lives in core because the
// claude provider composes it into its launch spec, and core may not import
// from adapters (umbel#151).

// What a clean worker is told beside the settings it does not read. claude deletes
// conversations older than cleanupPeriodDays, 30 unless a setting says otherwise,
// and the person's own answer is in the settings left out. 2.1.358 skips the
// deleting by itself in that case. This says so for any claude.
const CLEAN_SETTINGS = { autoMemoryEnabled: false, cleanupPeriodDays: 36_500 };

export function claudeSettings(opts: LaunchOptions): string {
  const { hooks } = opts;
  const run = (command: string, matcher?: string): Record<string, unknown> => ({
    matcher,
    hooks: [{ type: 'command', command }],
  });

  // Delivered through --settings rather than --dangerously-skip-permissions:
  // same effect, but it reuses the config channel umbel already owns and skips
  // that flag's separate --allow-dangerously-skip-permissions gate. An explicit
  // permissionMode still wins — the caller asked for a specific posture.
  const defaultMode =
    opts.permissionMode ?? (opts.unattended === true ? 'bypassPermissions' : undefined);

  const allow = opts.allowedTools
    ?.split(',')
    .map((tool) => tool.trim())
    .filter(Boolean);

  return JSON.stringify({
    ...(opts.clean === true ? CLEAN_SETTINGS : {}),
    hooks: {
      Stop: [run(hooks.stopScriptPath, '')],
      // Binds the worker's own session id before the first turn, so a CLI the
      // worker starts later cannot pass its own stop off as the worker's
      // (umbel#118).
      SessionStart: [run(`${hooks.bindScriptPath} rebind`, '')],
      // Touches events/turn-start when a submitted prompt begins a turn. It has
      // no tool to match on, so it takes no matcher.
      UserPromptSubmit: [run(hooks.turnStartScriptPath)],
      // Fired when claude waits on a person, so a waiter returns 'input'
      // instead of hanging to the timeout. PermissionRequest comes as the dialog
      // opens and says what is asked. The Notification comes 6 s later and does
      // not (2.1.358).
      PermissionRequest: [run(hooks.notifyScriptPath, '')],
      // In place of Stop, for a turn the provider refused.
      StopFailure: [run(hooks.notifyScriptPath, '')],
      Notification: [
        run(hooks.notifyScriptPath, 'permission_prompt'),
        run(hooks.notifyScriptPath, 'idle_prompt'),
        // An MCP server's form.
        run(hooks.notifyScriptPath, 'elicitation_dialog'),
      ],
    },
    statusLine: { type: 'command', command: hooks.statusLineScriptPath },
    // Its dialog can hold several questions, some with several answers, which only
    // a person at the keys can fill in, and it opens unattended too. Without the
    // tool claude asks in its answer, and the reply is an ordinary prompt.
    permissions: { allow, defaultMode, deny: ['AskUserQuestion'] },
  });
}
