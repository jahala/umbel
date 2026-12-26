import type { NeedsInputReason } from '../../core/notification.ts';
import type { RunningCommand } from '../../core/procs.ts';
import type { Usage } from '../../core/providers/types.ts';
import type { WaitReason } from '../../core/wait-reasons.ts';

export interface WaitResult {
  // The condition was met.
  stopped: boolean;
  reason: WaitReason;
  // With 'input', what the worker waits on a person for; `message` is its text.
  inputReason?: NeedsInputReason;
  // 'idle' names each watched source and how long it has been still;
  // 'provider-error' is the provider's own error; 'dead' the cause of death. With
  // 'stop' it is present only when the worker's final message had not reached
  // the transcript in time, so a read may lag.
  message?: string;
  // With 'dead', the status the process exited with. Absent when a signal ended
  // it; `message` names the signal.
  exitCode?: number;
  // With 'stop', the commands the worker's CLI left running in its pane
  // (umbel#106). Absent when the process listing could not be read.
  runningCommands?: RunningCommand[];
  // With 'stop', the token usage of the turn, when the provider reports it.
  usage?: Usage;
  // The pane when the wait gave up, so a stuck worker's cause is visible.
  paneSnapshot?: string;
}
