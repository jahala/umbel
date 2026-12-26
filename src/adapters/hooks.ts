import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { shellQuote } from '../core/confine.ts';
import type { Env } from '../core/env.ts';
import type { HookScripts } from '../core/providers/types.ts';
import { stateDir } from './fs-state.ts';
import { ownPath } from './own-path.ts';

// ---------------------------------------------------------------------------
// redact.sh: the way to disk for text a shell hook holds (umbel#82)
// ---------------------------------------------------------------------------

// The hooks run in a worker's environment, where no `umbel` need be on the PATH,
// so the script names the umbel that installed it. One JSON value in, the same
// one out without its secrets. When it fails it prints nothing, and its caller
// then leaves the text out. The worker's directory can hold a .env and a
// bunfig.toml, which bun reads where it starts, so it starts elsewhere.
function redactScript(): string {
  const compiled = Bun.main.startsWith('/$bunfs/');
  const { argv0, execPath: real, env } = process;
  const umbel = compiled
    ? [ownPath({ argv0, real, path: env.PATH ?? '', cwd: process.cwd() })]
    : [process.execPath, join(import.meta.dir, '..', 'main.ts')];
  return `#!/usr/bin/env bash
cd / && exec ${umbel.map(shellQuote).join(' ')} redact
`;
}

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
// TURN_START_HOOK_SCRIPT — the CLI accepted a submitted prompt
// ---------------------------------------------------------------------------

// The counterpart of the Stop hook. claude's UserPromptSubmit and gemini's
// BeforeAgent fire when a prompt is submitted and a turn begins, so `send` can
// prove the prompt landed instead of trusting that the keys reached the input
// box. claude's fires immediately even when the prompt is queued onto a turn
// already running (verified on 2.1.306). `send` snapshots this file's mtime
// before typing.
export const TURN_START_HOOK_SCRIPT: string = `#!/usr/bin/env bash
set -euo pipefail
state="\${UMBEL_STATE:?}/sessions/\${UMBEL_SESSION_ID:?}"
${WORKER_IDENTITY_GUARD}touch "$state/events/turn-start"
printf '%s turn-start\\n' "$(date +%s%N)" >> "$state/events/log"
`;

// ---------------------------------------------------------------------------
// NOTIFY_HOOK_SCRIPT — fired when the worker is BLOCKED waiting on the user
// ---------------------------------------------------------------------------

// The inverse of the Stop hook: the worker needs input (a permission prompt, or
// it has gone idle). APPENDS one JSON line per event to events/notification
// ({ts, hook_event_name, notification_type, message, error, tool_name, tool_input}) —
// append, not overwrite, so a transient permission prompt is never clobbered by a
// later idle ping. mtime advance = signal; core/notification.ts classifies the
// latest line. Of a tool's input only what is short is kept: a Write holds a file.
// claude's permission_prompt that follows an unanswered PermissionRequest is the
// same prompt again, saying less, so it is dropped. When the text cannot be
// redacted the line goes in without it: the caller must still hear of the prompt.
//
// claude's StopFailure comes here too: its provider refused the turn (umbel#207).
// One with an agent_id is a subagent's, whose turn alone it ended. The idle_prompt
// a minute after a refusal says only that claude waits, so it is dropped as well.
export const NOTIFY_HOOK_SCRIPT: string = `#!/usr/bin/env bash
set -euo pipefail
state="\${UMBEL_STATE:?}/sessions/\${UMBEL_SESSION_ID:?}"
${WORKER_IDENTITY_GUARD}asked="$state/events/notification"
if command -v jq >/dev/null 2>&1; then
  if printf '%s' "$payload" | jq -e '.hook_event_name == "StopFailure" and .agent_id != null' >/dev/null 2>&1; then
    exit 0
  fi
  if [ -f "$asked" ] && [ ! "$state/events/sent" -nt "$asked" ] && [ ! "$state/events/stop" -nt "$asked" ]; then
    latest=$(tail -n 1 "$asked")
    if printf '%s' "$payload" | jq -e --arg latest "$latest" '[.notification_type, ($latest | fromjson | .hook_event_name)] | . == ["permission_prompt", "PermissionRequest"] or . == ["idle_prompt", "StopFailure"]' >/dev/null 2>&1; then
      exit 0
    fi
  fi
  entry=$(printf '%s' "$payload" | jq -c '{ts: (now*1000|floor), hook_event_name: (.hook_event_name // null), notification_type: (.notification_type // null), message: (.message // (select(.hook_event_name == "StopFailure") | .last_assistant_message) // null), error: (.error // null), tool_name: (.tool_name // null), tool_input: (.tool_input | if type == "object" then with_entries(select(.value | tostring | length <= 4000)) else null end)}' 2>/dev/null || true)
  if ! kept=$(printf '%s' "$entry" | "$UMBEL_STATE/hooks/redact.sh" 2>/dev/null); then
    kept=$(printf '%s' "$entry" | jq -c '.message = null | .tool_input = null' 2>/dev/null || true)
  fi
  [ -z "$kept" ] || printf '%s\\n' "$kept" >> "$asked"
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
// line the worker prints is redacted and appended to the transcript, then shown
// on the pane as it came. A line that cannot be redacted is left out of the
// transcript, and so is a text_delta: it is a piece of the answer, a secret can
// be cut in two by it, and the turn's result carries the answer whole. When a
// line opens with the turn-end prefix the stop hook runs with the transcript's
// path, so the stop always follows the turn's last line on disk.
// pipefail keeps the worker's own exit status for launch.sh to record.
export const STREAM_WRAPPER_SCRIPT: string = `#!/usr/bin/env bash
set -o pipefail
transcript=$1
marker=$2
stop=$3
shift 3
stty -icanon -echo 2>/dev/null
"$@" | while IFS= read -r line || [ -n "$line" ]; do
  case $line in
    *'"text_delta":'*) ;;
    *) if kept=$(printf '%s' "$line" | "$UMBEL_STATE/hooks/redact.sh"); then printf '%s\n' "$kept" >> "$transcript"; fi ;;
  esac
  printf '%s\n' "$line"
  case $line in
    "$marker"*) jq -cn --arg p "$transcript" '{transcript_path: $p}' | "$stop" ;;
  esac
done
`;

// ---------------------------------------------------------------------------
// ensureGlobalHooks — install stop.sh idempotently
// ---------------------------------------------------------------------------

export async function ensureGlobalHooks(env: Env = {}): Promise<HookScripts> {
  const hooksDir = join(stateDir(env), 'hooks');
  await mkdir(hooksDir, { recursive: true });
  const install = async (file: string, script: string): Promise<string> => {
    const path = join(hooksDir, file);
    // Renamed into place: a running worker's hook must never find half a script.
    const tmp = `${path}.tmp.${crypto.randomUUID()}`;
    await writeFile(tmp, script, 'utf8');
    await chmod(tmp, 0o755);
    await rename(tmp, path);
    return path;
  };
  await install('redact.sh', redactScript());
  return {
    stopScriptPath: await install('stop.sh', STOP_HOOK_SCRIPT),
    notifyScriptPath: await install('notify.sh', NOTIFY_HOOK_SCRIPT),
    bindScriptPath: await install('bind.sh', BIND_HOOK_SCRIPT),
    statusLineScriptPath: await install('statusline.sh', STATUSLINE_SCRIPT),
    turnStartScriptPath: await install('turn-start.sh', TURN_START_HOOK_SCRIPT),
    launchScriptPath: await install('launch.sh', EXEC_WRAPPER_SCRIPT),
    streamScriptPath: await install('stream.sh', STREAM_WRAPPER_SCRIPT),
  };
}

// ---------------------------------------------------------------------------
// installGlobalPlugin: a provider's plugin, in opencode's own plugin directory
// ---------------------------------------------------------------------------

// opencode 1.18.18 loads each {plugin,plugins}/*.{ts,js} under its global config
// directory at launch, so one file serves every state root and the user's
// opencode.jsonc is never read or written (umbel#53, umbel#124). Written on
// every spawn, so the plugin is always this umbel's. Answers whether opencode has
// had none until now.
export async function installGlobalPlugin(
  spec: { fileName: string; content: string },
  env: Env = {},
): Promise<boolean> {
  const configHome =
    env.XDG_CONFIG_HOME ??
    process.env.XDG_CONFIG_HOME ??
    join(env.HOME ?? process.env.HOME ?? homedir(), '.config');
  const pluginDir = join(configHome, 'opencode', 'plugin');
  await mkdir(pluginDir, { recursive: true });
  const path = join(pluginDir, spec.fileName);
  const isNew = !(await Bun.file(path).exists());
  await writeFile(path, spec.content, 'utf8');
  return isNew;
}
