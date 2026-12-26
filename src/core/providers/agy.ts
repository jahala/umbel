import { agyTranscript } from './agy-transcript.ts';
import type { AgentProvider, ProviderLaunchSpec } from './types.ts';

export const AgyProvider: AgentProvider = {
  ...agyTranscript,

  name: 'agy',
  supportsUnattended: true,
  supportsAllowedTools: false,
  supportsClean: false,
  permissionModes: [],

  // Informational: agy has no hooks. The stream wrapper runs stop.sh on each
  // line starting with stream.turnEndPrefix.
  stopEventName: 'result',

  stream: {
    // One line even for a multi-line prompt: JSON.stringify escapes newlines.
    encodePrompt(prompt: string): string {
      return JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } });
    },
    turnEndPrefix: '{"event":"result"',
  },

  readyMatch: /^\{"event":"init"/m,

  // Whole-line, taken from the installed 1.2.10 binary
  // (test/fixtures/sign-in/agy-1.2.10-sign-in.txt). agy then waits on stderr
  // for a pasted authorization code.
  signInMatch: /^Authentication required\. Please visit the URL to log in:$/m,

  buildLaunch(opts): ProviderLaunchSpec {
    const args: string[] = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--add-dir',
      opts.realCwd,
    ];
    if (opts.unattended === true) {
      args.push('--dangerously-skip-permissions');
    }
    if (opts.model !== undefined) {
      args.push('--model', opts.model);
    }
    // -p takes an argument; the empty one leaves the prompts to stdin, which
    // is how the stream wrapper feeds each turn.
    args.push('-p=');

    return {
      bin: 'agy',
      args,
      env: {},
      files: [],
    };
  },

  // `agy models` prints `<id>\t<label>` lines; spawn takes the first token
  // and refuses a --model that isn't among them.
  listModels(bin: string): readonly string[] {
    return [bin, 'models'];
  },
};
