import type { HookScripts, LaunchOptions } from '../../src/core/providers/types.ts';

export const HOOKS: HookScripts = {
  stopScriptPath: '/umbel/hooks/stop.sh',
  notifyScriptPath: '/umbel/hooks/notify.sh',
  bindScriptPath: '/umbel/hooks/bind.sh',
  statusLineScriptPath: '/umbel/hooks/statusline.sh',
  turnStartScriptPath: '/umbel/hooks/turn-start.sh',
  launchScriptPath: '/umbel/hooks/launch.sh',
  streamScriptPath: '/umbel/hooks/stream.sh',
};

// What spawn hands a provider, with only the parts a test is about spelled out.
export function launchOptions(extra: Partial<LaunchOptions> = {}): LaunchOptions {
  return {
    cwd: '/home/user/project',
    realCwd: '/home/user/project',
    hooks: HOOKS,
    stateDir: '/state',
    userCodexHome: '/home/user/.codex',
    ...extra,
  };
}
