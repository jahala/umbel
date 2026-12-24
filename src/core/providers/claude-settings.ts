import type { LaunchOptions } from './types.ts';

// Pure: builds a JSON string and touches nothing. It lives in core because the
// claude provider composes it into its launch spec, and core may not import
// from adapters (umbel#151).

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
      // instead of hanging to the timeout.
      Notification: [
        run(hooks.notifyScriptPath, 'permission_prompt'),
        run(hooks.notifyScriptPath, 'idle_prompt'),
      ],
    },
    statusLine: { type: 'command', command: hooks.statusLineScriptPath },
    permissions:
      allow === undefined && defaultMode === undefined ? undefined : { allow, defaultMode },
  });
}
