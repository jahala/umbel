import { parseObject } from '../json.ts';
import plugin from './opencode-plugin.js' with { type: 'text' };
import { opencodeTranscript } from './opencode-transcript.ts';
import type { AgentProvider, ProviderLaunchSpec } from './types.ts';

export const OpenCodeProvider: AgentProvider = {
  ...opencodeTranscript,

  name: 'opencode',
  supportsUnattended: true,
  supportsAllowedTools: false,
  supportsClean: false,
  permissionModes: [],
  inheritEnv: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT'],

  stopEventName: 'session.status',

  // The plugin touches this on session.status busy, so send can confirm that a
  // submitted prompt started a turn instead of trusting that it landed.
  turnStartEvent: 'turn-start',

  // opencode's TUI shows no startup dialogs in a fresh cwd.
  startupDialogs: [],

  readyMatch: /Ask anything\.\.\.|Build · /,

  buildLaunch(opts): ProviderLaunchSpec {
    const args: string[] = [];
    if (opts.unattended === true) {
      args.push('--auto');
    }
    if (opts.model !== undefined) {
      args.push('-m', opts.model);
    }
    return {
      bin: 'opencode',
      args,
      // The autoupdate check runs asynchronously after launch and opens a
      // modal that holds the keyboard until it is answered. The first prompt
      // then lands on the modal and no turn starts (umbel#116).
      env: { OPENCODE_DISABLE_AUTOUPDATE: '1' },
      // opencode uses a global plugin (installed by installGlobalPlugin), not
      // per-cwd config files. Nothing to write into the session cwd.
      files: [],
    };
  },

  // Its question dialog fires no event umbel sees, so a worker that asked was busy
  // until the deadline, unattended or not. Without the tool opencode asks in its
  // answer. What the caller permits or denies besides is kept.
  reconcileEnv(env) {
    const caller = parseObject(env.OPENCODE_PERMISSION ?? '{}') ?? {};
    return { ...env, OPENCODE_PERMISSION: JSON.stringify({ ...caller, question: 'deny' }) };
  },

  exportTranscript(bin: string, sessionId: string): readonly string[] {
    return [bin, 'export', sessionId];
  },

  // opencode binds an unknown -m to whatever provider it falls back to, so a
  // free local model could silently become a paid remote one (umbel#53).
  listModels(bin: string): readonly string[] {
    return [bin, 'models'];
  },

  // `opencode models` reads opencode's local SQLite database. A simultaneous
  // spawn writing it makes the reader exit 1 with this line, and the listing
  // is there a moment later, so spawn retries only this failure (umbel#169).
  busyStoreMatch: /database is locked/,

  globalPlugin: {
    fileName: 'opencode-stop.ts',
    content: plugin,
    // opencode 1.18.18 fetches a plugin's dependencies the first time it meets
    // one. Its TUI takes a minute over that, blank and deaf to what is typed.
    settle: (bin) => [bin, 'models'],
  },
};
