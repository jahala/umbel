import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../core/env.ts';
import { OpencodeConfigUnparsableError } from '../core/errors.ts';
import { removeUmbelPluginEntries } from '../core/providers/opencode.ts';
import { stateDir } from './fs-state.ts';

// ---------------------------------------------------------------------------
// STOP_HOOK_SCRIPT — the script installed globally
// ---------------------------------------------------------------------------

// A hook event belongs to the worker only when it carries the id bound at
// startup (umbel#118). A CLI the worker starts inherits UMBEL_STATE and
// UMBEL_SESSION_ID, so its own end of turn would otherwise fire the worker's
// stop. The id is the provider's session id; each provider's start event binds
// it once through bind.sh. Once bound, an event that carries no id is refused
// too: it cannot be shown to be the worker's own, and a nested CLI's event is
// exactly the case the binding exists to reject (umbel#160). With nothing bound
// the old behaviour stands, and so does it when jq is missing, so a machine
// without jq never silences a worker (agy's stream wrapper sends no id and
// never binds).
const WORKER_IDENTITY_GUARD: string = `mkdir -p "$state/events"
payload=$(cat || true)
hook_has_jq=0
event_session=''
if command -v jq >/dev/null 2>&1; then
  hook_has_jq=1
  event_session=$(printf '%s' "$payload" | jq -r '.session_id // empty' 2>/dev/null || true)
fi
bound_session=''
if [ -f "$state/events/worker-session" ]; then
  bound_session=$(cat "$state/events/worker-session" 2>/dev/null || true)
fi
if [ -n "$bound_session" ] && [ "$hook_has_jq" -eq 1 ]; then
  if [ -z "$event_session" ] || [ "$event_session" != "$bound_session" ]; then
    exit 0
  fi
fi
`;

// Every payload names the transcript the session writes. Renamed into place, so
// a reader never sees half a path; a payload without one leaves the last.
const RECORD_TRANSCRIPT: string = `if command -v jq >/dev/null 2>&1; then
  transcript=$(printf '%s' "$payload" | jq -r '.transcript_path // empty' 2>/dev/null || true)
  if [ -n "$transcript" ]; then
    printf '%s\\n' "$transcript" > "$state/events/.transcript-path.tmp.$$"
    mv -f "$state/events/.transcript-path.tmp.$$" "$state/events/transcript-path"
  fi
fi
`;

// Stop hook script. Receives the lifecycle JSON payload on stdin (per Claude
// Code, Codex, and Gemini conventions — all three include transcript_path).
// Capture transcript_path FIRST, then touch the stop sentinel — waiters that
// watch events/stop are guaranteed to find the path on disk after the mtime
// advances.
export const STOP_HOOK_SCRIPT: string = `#!/usr/bin/env bash
set -euo pipefail
state="\${UMBEL_STATE:?}/sessions/\${UMBEL_SESSION_ID:?}"
${WORKER_IDENTITY_GUARD}${RECORD_TRANSCRIPT}touch "$state/events/stop"
printf '%s stop\\n' "$(date +%s%N)" >> "$state/events/log"
`;

// ---------------------------------------------------------------------------
// TURN_START_HOOK_SCRIPT — claude accepted a submitted prompt
// ---------------------------------------------------------------------------

// The counterpart of the Stop hook. Claude's UserPromptSubmit event fires when
// a prompt is submitted and a turn begins, so `send` can prove the prompt
// landed instead of trusting that the keys reached the input box. It fires
// immediately even when the prompt is queued onto a turn already running
// (verified on 2.1.306). `send` snapshots this file's mtime before typing.
export const TURN_START_HOOK_SCRIPT: string = `#!/usr/bin/env bash
set -euo pipefail
state="\${UMBEL_STATE:?}/sessions/\${UMBEL_SESSION_ID:?}"
mkdir -p "$state/events"
cat >/dev/null || true
touch "$state/events/turn-start"
printf '%s turn-start\\n' "$(date +%s%N)" >> "$state/events/log"
`;

// ---------------------------------------------------------------------------
// NOTIFY_HOOK_SCRIPT — fired when the worker is BLOCKED waiting on the user
// ---------------------------------------------------------------------------

// The inverse of the Stop hook: the worker needs input (a permission prompt, or
// it has gone idle). APPENDS one JSON line per event to events/notification
// ({ts, hook_event_name, notification_type, message, tool_name}) — append, not
// overwrite, so a transient permission prompt is never clobbered by a later idle
// ping. mtime advance = signal; core/notification.ts classifies the latest line.
export const NOTIFY_HOOK_SCRIPT: string = `#!/usr/bin/env bash
set -euo pipefail
state="\${UMBEL_STATE:?}/sessions/\${UMBEL_SESSION_ID:?}"
${WORKER_IDENTITY_GUARD}if command -v jq >/dev/null 2>&1; then
  printf '%s' "$payload" | jq -c '{ts: (now*1000|floor), hook_event_name: (.hook_event_name // null), notification_type: (.notification_type // null), message: (.message // null), tool_name: (.tool_name // null)}' >> "$state/events/notification" 2>/dev/null || true
else
  printf '{"ts":%s}\\n' "$(( $(date +%s) * 1000 ))" >> "$state/events/notification"
fi
printf '%s notify\\n' "$(date +%s%N)" >> "$state/events/log"
`;

// ---------------------------------------------------------------------------
// BIND_HOOK_SCRIPT — records the session id the provider launched once
// ---------------------------------------------------------------------------

// Every provider's start event carries the id of the session it started
// (claude and codex SessionStart, the opencode plugin's first event). Writing it
// to events/worker-session is what lets stop.sh and notify.sh tell the worker's
// own hook from one a nested CLI fired. First writer wins: the binding exists
// before any prompt, and replacing it later would hand the worker's identity to
// whatever ran last. `bind.sh rebind` replaces it, for a CLI whose start event
// only the worker can fire: a claude the worker starts has no umbel settings,
// so every claude SessionStart is the worker's own, and /clear gives the
// worker a new session id that must keep counting. The same payload names the
// transcript, so a read mid-turn needs no stop to have found it (umbel#68).
export const BIND_HOOK_SCRIPT: string = `#!/usr/bin/env bash
set -euo pipefail
state="\${UMBEL_STATE:?}/sessions/\${UMBEL_SESSION_ID:?}"
mkdir -p "$state/events"
if [ "\${1:-}" != "rebind" ] && [ -f "$state/events/worker-session" ]; then
  exit 0
fi
payload=$(cat || true)
if command -v jq >/dev/null 2>&1; then
  session_id=$(printf '%s' "$payload" | jq -r '.session_id // empty' 2>/dev/null || true)
  if [ -n "$session_id" ]; then
    printf '%s' "$session_id" > "$state/events/.worker-session.tmp.$$"
    mv -f "$state/events/.worker-session.tmp.$$" "$state/events/worker-session"
    printf '%s bind\\n' "$(date +%s%N)" >> "$state/events/log"
  fi
fi
${RECORD_TRANSCRIPT}`;

// ---------------------------------------------------------------------------
// STATUSLINE_SCRIPT — captures the statusLine payload as structured state
// ---------------------------------------------------------------------------

// claude runs statusLine on every render and hands it a JSON snapshot on stdin
// that carries subscription rate-limit usage. Writing it to the events dir turns
// a presentational pane line into state a caller can branch on, without
// scraping the pane. Rendered output is deliberately empty: nobody reads a
// headless worker's status line, and printing to it would only churn the pane
// that idle-detection watches.
export const STATUSLINE_SCRIPT: string = `#!/usr/bin/env bash
set -euo pipefail
state="\${UMBEL_STATE:?}/sessions/\${UMBEL_SESSION_ID:?}"
mkdir -p "$state/events"
# Rename into place so a concurrent reader never sees a half-written file.
cat > "$state/events/quota.part"
mv -f "$state/events/quota.part" "$state/events/quota"
`;

// ---------------------------------------------------------------------------
// EXEC_WRAPPER_SCRIPT — launches the worker and records how it ended
// ---------------------------------------------------------------------------

// The worker's pane runs this with the name of the tmux buffer holding the
// worker's environment, then the worker's argv. The environment never rides an
// argv (umbel#93): the buffer is read through a pipe and deleted, every variable
// the pane inherited is dropped except the ones tmux sets to describe the pane,
// and the worker's own exports are applied, all with builtins, so no process
// the wrapper starts carries a value on its command line.
//
// Installed as launch.sh, not exec.sh: every spawn rewrites its wrapper, and an
// older umbel still running (a long-lived MCP server) owns exec.sh. Sharing one
// file would hand each version the other's argv.
//
// It then writes events/exit ({"exitCode":N} or {"signal":"SIGTERM"}) when the
// process ends, and ends the same way, so tmux's own pane status still agrees. tmux builds differ in
// whether they record a dead pane's status at all (ubuntu's 3.4 did not,
// umbel#91); this record does not depend on one.
//
// The worker runs as a background job so the wrapper's traps fire while it
// waits; `<&0` keeps the pane's tty as its stdin. HUP and TERM are forwarded and
// remembered, so a worker that exits cleanly after one still reads as ended by
// it. USR1 and USR2 are forwarded only. The events dir is never created here:
// a purged session must stay purged. INT and QUIT come from the tty to the
// whole process group, so the wrapper just survives them: a no-op trap, which
// unlike an ignored signal is not inherited by the worker.
export const EXEC_WRAPPER_SCRIPT: string = `#!/usr/bin/env bash
buffer=$1
shift
if ! worker_env=$(tmux show-buffer -b "$buffer"); then
  echo "umbel: the worker's environment was not handed over" >&2
  exit 1
fi
tmux delete-buffer -b "$buffer" 2>/dev/null
while IFS= read -r name; do
  case $name in
    TERM | TERM_PROGRAM | TERM_PROGRAM_VERSION | COLORTERM | TMUX | TMUX_PANE) ;;
    *) unset "$name" 2>/dev/null ;;
  esac
done < <(compgen -e)
eval "$worker_env"
events="\${UMBEL_STATE:?}/sessions/\${UMBEL_SESSION_ID:?}/events"
child=''
trapped=''
forward() {
  if [ -n "$child" ]; then kill -s "$1" "$child" 2>/dev/null || true; fi
}
for sig in HUP TERM; do
  trap "trapped=$sig; forward $sig" "$sig"
done
for sig in USR1 USR2; do
  trap "forward $sig" "$sig"
done
trap ':' INT QUIT
"$@" <&0 &
child=$!
# A trapped signal interrupts wait before the worker is gone; wait again until
# it is, then once more for the status bash kept for it.
while wait "$child"; [ $? -gt 128 ] && kill -0 "$child" 2>/dev/null; do :; done
wait "$child" 2>/dev/null
status=$?
signal=''
if [ "$status" -gt 128 ] && name=$(kill -l "$((status - 128))" 2>/dev/null); then
  signal="SIG\${name#SIG}"
elif [ -n "$trapped" ]; then
  signal="SIG$trapped"
fi
if [ -d "$events" ]; then
  if [ -n "$signal" ]; then
    printf '{"signal":"%s"}' "$signal" > "$events/.exit.tmp.$$"
  else
    printf '{"exitCode":%d}' "$status" > "$events/.exit.tmp.$$"
  fi
  mv -f "$events/.exit.tmp.$$" "$events/exit" 2>/dev/null
fi
if [ -n "$signal" ]; then
  trap - "\${signal#SIG}"
  kill -s "\${signal#SIG}" $$
fi
exit "$status"
`;

// ---------------------------------------------------------------------------
// STREAM_WRAPPER_SCRIPT — runs a worker that speaks a line protocol (umbel#113)
// ---------------------------------------------------------------------------

// usage: stream.sh <transcript> <turn-end-prefix> <stop-hook> <bin> [args...]
// The pane's tty goes non-canonical and silent first: a canonical tty on macOS
// holds a line to 1024 bytes, and send types each prompt as one line. Each
// line the worker prints is appended to the transcript, then shown on the
// pane; a line opening with the turn-end prefix runs the stop hook with the
// transcript's path, so the stop always follows the turn's last line on disk.
// pipefail keeps the worker's own exit status for launch.sh to record.
export const STREAM_WRAPPER_SCRIPT: string = `#!/usr/bin/env bash
set -o pipefail
transcript=$1
marker=$2
stop=$3
shift 3
stty -icanon -echo 2>/dev/null
"$@" | while IFS= read -r line || [ -n "$line" ]; do
  printf '%s\n' "$line" >> "$transcript"
  printf '%s\n' "$line"
  case $line in
    "$marker"*) jq -cn --arg p "$transcript" '{transcript_path: $p}' | "$stop" ;;
  esac
done
`;

// ---------------------------------------------------------------------------
// ensureGlobalHooks — install stop.sh idempotently
// ---------------------------------------------------------------------------

export async function ensureGlobalHooks(env: Env = {}): Promise<{
  stopScriptPath: string;
  notifyScriptPath: string;
  bindScriptPath: string;
  statusLineScriptPath: string;
  turnStartScriptPath: string;
  launchScriptPath: string;
  streamScriptPath: string;
}> {
  const hooksDir = join(stateDir(env), 'hooks');
  await mkdir(hooksDir, { recursive: true });

  const stopScriptPath = join(hooksDir, 'stop.sh');
  await writeFile(stopScriptPath, STOP_HOOK_SCRIPT, { encoding: 'utf8' });
  await chmod(stopScriptPath, 0o755);

  const bindScriptPath = join(hooksDir, 'bind.sh');
  await writeFile(bindScriptPath, BIND_HOOK_SCRIPT, { encoding: 'utf8' });
  await chmod(bindScriptPath, 0o755);

  const notifyScriptPath = join(hooksDir, 'notify.sh');
  await writeFile(notifyScriptPath, NOTIFY_HOOK_SCRIPT, { encoding: 'utf8' });
  await chmod(notifyScriptPath, 0o755);

  const statusLineScriptPath = join(hooksDir, 'statusline.sh');
  await writeFile(statusLineScriptPath, STATUSLINE_SCRIPT, { encoding: 'utf8' });
  await chmod(statusLineScriptPath, 0o755);

  const turnStartScriptPath = join(hooksDir, 'turn-start.sh');
  await writeFile(turnStartScriptPath, TURN_START_HOOK_SCRIPT, { encoding: 'utf8' });
  await chmod(turnStartScriptPath, 0o755);

  const launchScriptPath = join(hooksDir, 'launch.sh');
  await writeFile(launchScriptPath, EXEC_WRAPPER_SCRIPT, { encoding: 'utf8' });
  await chmod(launchScriptPath, 0o755);

  const streamScriptPath = join(hooksDir, 'stream.sh');
  await writeFile(streamScriptPath, STREAM_WRAPPER_SCRIPT, { encoding: 'utf8' });
  await chmod(streamScriptPath, 0o755);

  return {
    stopScriptPath,
    notifyScriptPath,
    bindScriptPath,
    statusLineScriptPath,
    turnStartScriptPath,
    launchScriptPath,
    streamScriptPath,
  };
}

// ---------------------------------------------------------------------------
// installGlobalPlugin — write a provider's JS plugin into opencode's global
// plugin directory, which opencode scans on every launch, and drop the
// per-state-root entries an older umbel registered in opencode.jsonc.
// Idempotent. Side effects at the edge.
// ---------------------------------------------------------------------------

export async function installGlobalPlugin(
  spec: { fileName: string; content: string },
  env: Env = {},
): Promise<void> {
  // Resolve the opencode global config path, respecting XDG_CONFIG_HOME.
  const xdgCfgHome =
    env.XDG_CONFIG_HOME ??
    process.env.XDG_CONFIG_HOME ??
    join(env.HOME ?? process.env.HOME ?? homedir(), '.config');
  const opencodeDir = join(xdgCfgHome, 'opencode');

  // Migrate first: a config umbel cannot read refuses the spawn and leaves the
  // plugin directory untouched.
  const cfgPath = join(opencodeDir, 'opencode.jsonc');
  let existing: string | null = null;
  try {
    existing = await readFile(cfgPath, 'utf8');
  } catch {
    // no config yet: nothing to migrate
  }

  const migrated = removeUmbelPluginEntries(existing);
  if (migrated.kind === 'unparsable') {
    throw new OpencodeConfigUnparsableError(
      cfgPath,
      migrated.line,
      migrated.column,
      migrated.reason,
    );
  }
  if (migrated.kind === 'write') await writeFile(cfgPath, migrated.content, { encoding: 'utf8' });

  // One plugin file for every state root. opencode 1.18.18 loads each
  // {plugin,plugins}/*.{ts,js} under its global config dir, so no entry is
  // needed in opencode.jsonc (umbel#124). Rewriting it every spawn replaces an
  // older umbel's copy.
  const pluginDir = join(opencodeDir, 'plugin');
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, spec.fileName), spec.content, { encoding: 'utf8' });
}
