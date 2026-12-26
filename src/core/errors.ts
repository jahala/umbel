import { signInCauseNote } from './startup-dialogs.ts';
import { type FailedWaitReason, WAIT_FAILURES } from './wait-reasons.ts';

export class SessionNotFoundError extends Error {
  override name = 'SessionNotFoundError';

  constructor(public sessionName: string) {
    super(`Session not found: ${sessionName}. umbel ls --all lists the ones there are.`);
  }
}

export class SessionDeadError extends Error {
  override name = 'SessionDeadError';

  constructor(
    public sessionName: string,
    public reason: string,
  ) {
    super(`Session dead: ${sessionName} — ${reason}`);
  }
}

// The worker is known but has written no transcript: no turn has begun, or its
// hooks named no file.
export class NoTranscriptError extends Error {
  override name = 'NoTranscriptError';

  constructor(public sessionName: string) {
    super(`No transcript yet: ${sessionName} has not answered a prompt`);
  }
}

export class TmuxError extends Error {
  override name = 'TmuxError';

  constructor(
    public cmd: string,
    public stderr: string,
  ) {
    super(`tmux ${cmd} failed: ${stderr}`);
  }
}

export class WorkflowCycleError extends Error {
  override name = 'WorkflowCycleError';

  constructor(public workers: string[]) {
    super(`Workflow cycle detected: ${workers.join(' → ')}`);
  }
}

export class UmbelUsageError extends Error {
  override name = 'UmbelUsageError';
}

export class ProviderUnknownError extends Error {
  override name = 'ProviderUnknownError';

  constructor(
    public providerName: string,
    validProviders?: readonly string[],
  ) {
    const valid =
      validProviders !== undefined && validProviders.length > 0
        ? `. Valid providers: ${validProviders.join(', ')}`
        : '';
    super(`Unknown provider: ${providerName}${valid}`);
  }
}

export class EnvRefUnresolvedError extends Error {
  override name = 'EnvRefUnresolvedError';

  constructor(
    public key: string,
    public sourceVar: string,
  ) {
    super(`env ${key}: {fromEnv: "${sourceVar}"} — source variable ${sourceVar} is not set`);
  }
}

// A whole turn was asked for in one call (`umbel -p`, a workflow step) and it
// ended without an answer. The reason is the wait's own, and so is its exit code.
export class TurnFailedError extends Error {
  override name = 'TurnFailedError';

  constructor(
    public sessionName: string,
    public reason: FailedWaitReason,
    public detail?: string,
  ) {
    super(
      `${sessionName} ${WAIT_FAILURES[reason]}${detail === undefined || detail === '' ? '' : `: ${detail}`}`,
    );
  }
}

export class AllowedToolsUnsupportedError extends Error {
  override name = 'AllowedToolsUnsupportedError';

  constructor(public providerName: string) {
    super(
      `--allowed-tools is not supported by provider '${providerName}'. Only 'claude' supports it.`,
    );
  }
}

export class UnattendedUnsupportedError extends Error {
  override name = 'UnattendedUnsupportedError';

  constructor(public providerName: string) {
    super(
      `Provider '${providerName}' has no unattended mode: it would prompt a human who isn't there. ` +
        'Refused at spawn rather than wedging on the prompt later.',
    );
  }
}

// A read-only worker is one the operating system holds to it. Where that cannot
// be done, no worker starts: its caller would take it for one (umbel#92).
export class ReadOnlyUnavailableError extends Error {
  override name = 'ReadOnlyUnavailableError';

  constructor(reason: string) {
    super(`No read-only worker started: ${reason}`);
  }
}

// A CLI with no credentials opens on its sign-in screen and waits for a person
// there, so every wait on it would run to its deadline (umbel#105). The screen
// can also carry the reason authentication failed (umbel#166).
export class ProviderNotSignedInError extends Error {
  override name = 'ProviderNotSignedInError';

  constructor(
    public providerName: string,
    public line: string,
    public screenCause?: string,
  ) {
    super(
      (screenCause === undefined
        ? `${providerName} is not signed in here`
        : `${providerName} could not sign in here`) +
        `: it opened on its sign-in screen ("${line}").` +
        signInCauseNote(screenCause) +
        (screenCause === undefined
          ? ` A person must run ${providerName} once in a terminal and sign in; then spawn again.`
          : ` A person must resolve this in ${providerName} once in a terminal; then spawn again.`),
    );
  }
}

// `tmux new-session -d` exits 0 once the server accepts the command, which is
// not the same as the session existing afterwards: with no server already
// running (under nohup, systemd, a detached CI step) the server can fail to
// survive detachment and take the session with it. Reported as umbel#54.
export class SessionNotCreatedError extends Error {
  override name = 'SessionNotCreatedError';

  // The status the worker exited with, when it started and then died during
  // startup and tmux recorded one. Absent when it was killed by a signal, and
  // when no session came up at all.
  readonly exitCode: number | undefined;

  // `died` distinguishes the two ways a spawn comes back empty-handed: the
  // worker's pane exists and is dead (it ran and exited — its status is the
  // diagnosis, with what it had printed), or there is no session at all.
  constructor(
    public sessionName: string,
    died?: { exitCode: number | undefined; printed: string },
  ) {
    super(
      died === undefined
        ? `Session ${sessionName} was not created: tmux reported success but no session exists. ` +
            'Most likely no tmux server could be started in this environment — check that the ' +
            'socket directory is writable (TMUX_TMPDIR) when running detached (nohup/systemd).'
        : `Session ${sessionName} was not created: the worker exited during startup ` +
            `${died.exitCode !== undefined ? `with status ${died.exitCode}` : 'without a status (killed by a signal)'}. ` +
            (died.printed === '' ? 'It printed nothing.' : `It printed:\n${died.printed}`),
    );
    this.exitCode = died?.exitCode;
  }
}

// A provider that lists its models is checked before a worker exists: opencode
// falls back to another model when -m names one it does not know (umbel#53).
const LISTED_MODELS_SHOWN = 10;

export class ModelUnknownError extends Error {
  override name = 'ModelUnknownError';

  constructor(
    public provider: string,
    public model: string,
    public listed: readonly string[],
  ) {
    const shown = listed.slice(0, LISTED_MODELS_SHOWN).join(', ');
    const more =
      listed.length > LISTED_MODELS_SHOWN
        ? ` and ${listed.length - LISTED_MODELS_SHOWN} more (run \`${provider} models\`)`
        : '';
    super(
      `Unknown model: ${model}. ${provider} lists ${listed.length === 0 ? 'no models' : `${shown}${more}`}.`,
    );
  }
}

// A model list umbel could not read means umbel cannot vouch for the model, so
// the spawn is refused rather than launched on a guess.
export class ModelListUnavailableError extends Error {
  override name = 'ModelListUnavailableError';

  constructor(
    public model: string,
    public detail: string,
  ) {
    super(`Cannot check model ${model}: listing models failed. ${detail.trim()}`);
  }
}

// The worker kept the prompt in its input box through every Enter send is
// allowed to press, so no turn began (jahala/umbel#77). The pane is carried so
// the caller sees what the worker shows; the session is left alive.
export class SendNotSubmittedError extends Error {
  override name = 'SendNotSubmittedError';

  constructor(
    public sessionName: string,
    public paneSnapshot: string,
    public enters: number,
    public pendingLine: string,
  ) {
    super(
      `Prompt not submitted to ${sessionName}: input still pending (${pendingLine}) after ${enters} Enters.`,
    );
  }
}

const QUOTED_LINES = 12;

const lastLines = (screen: string): string =>
  screen
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
    .slice(-QUOTED_LINES)
    .join('\n');

// The worker reported no turn after the prompt was typed, so something other
// than its input box took the paste and the Enter (jahala/umbel#116). send must
// not report success for a prompt that never landed. The end of the screen is
// quoted, since what is in the way is on it; the session is left alive.
export class SendTurnNotStartedError extends Error {
  override name = 'SendTurnNotStartedError';

  constructor(
    public sessionName: string,
    public paneSnapshot: string,
    public waitedMs: number,
  ) {
    super(
      `Prompt not started on ${sessionName}: no turn began within ${Math.round(waitedMs / 1000)}s of typing it. ` +
        `Its screen ends with:\n${lastLines(paneSnapshot)}`,
    );
  }
}

// A host's command could not run, did not answer in time, or answered with
// something that is not umbel's. Its own exit code (69, sysexits' "service
// unavailable"), so a caller tells a host that is down from a worker that failed.
export const HOST_UNREACHABLE_EXIT_CODE = 69;

export class HostUnreachableError extends Error {
  override name = 'HostUnreachableError';

  constructor(
    public hostName: string,
    public detail: string,
    // False when its command never ran, so nothing can have happened there.
    public asked = true,
  ) {
    super(`host '${hostName}' did not answer: ${detail}`);
  }
}

// The classes an error from another umbel is rebuilt as. A host reports a
// failure by its exit code plus `{"error": <class name>, "message": ...}` on
// stderr; the class name is needed because exit code 1 alone is shared by most
// of them.
const WIRE_ERRORS: Record<string, abstract new (...args: never[]) => Error> = {
  SessionNotFoundError,
  SessionDeadError,
  NoTranscriptError,
  TmuxError,
  WorkflowCycleError,
  UmbelUsageError,
  ProviderUnknownError,
  EnvRefUnresolvedError,
  TurnFailedError,
  AllowedToolsUnsupportedError,
  UnattendedUnsupportedError,
  ReadOnlyUnavailableError,
  ProviderNotSignedInError,
  SessionNotCreatedError,
  ModelUnknownError,
  ModelListUnavailableError,
  SendNotSubmittedError,
  SendTurnNotStartedError,
  HostUnreachableError,
};

// PURE. The error a host reported, as an instance of the same class with the
// host's message, so a face maps it to the same exit code and a caller that
// tells classes apart (`instanceof SessionDeadError`) still can. The
// constructor is not run: it would rebuild the message from fields the wire
// does not carry. A name umbel does not know stays a plain Error.
export function errorFromWire(name: string, message: string): Error {
  const cls = Object.hasOwn(WIRE_ERRORS, name) ? WIRE_ERRORS[name] : undefined;
  const err: Error = cls === undefined ? new Error(message) : Object.create(cls.prototype);
  Object.defineProperty(err, 'name', { value: cls === undefined ? 'Error' : name });
  Object.defineProperty(err, 'message', { value: message });
  return err;
}
