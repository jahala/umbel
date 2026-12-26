#!/usr/bin/env bash
# Fake `claude` binary for e2e tests.
# Env vars:
#   UMBEL_STATE           (so hook can find session dir)
#   UMBEL_SESSION_ID      (passed by umbel when launching)
#   FAKE_CLAUDE_DELAY     optional, ms to sleep before responding (default 0)
#   FAKE_CLAUDE_JSONL_DIR optional, write JSONL here instead of ~/.claude/projects/...
#   FAKE_CLAUDE_HOOK      optional, exec this (stop.sh) when done
#   FAKE_CLAUDE_SUBAGENT_MS optional, ms a silent subagent runs: nothing on the pane,
#                         one line every 300 ms to <transcript>/subagents/agent-fake.jsonl,
#                         and keeps writing until the turn's stop fires
#   FAKE_CLAUDE_HANG_MS   optional, ms to hang mid-turn: nothing on the pane, nothing written
#   FAKE_CLAUDE_INFLIGHT_MS optional, ms a model request stays in flight: writes the
#                         api-request entry real claude writes as it sends, then
#                         nothing until the answer lands
#   FAKE_CLAUDE_PANE_MS   optional, ms to print a progress line to the pane every 500 ms,
#                         and keeps printing until the turn's stop fires
#   FAKE_CLAUDE_ERROR     optional, print this line to the pane at the start of a turn
#   FAKE_CLAUDE_ERROR_FILE optional, a file: print its contents as the error line,
#                         wrapped rows and all
#   FAKE_CLAUDE_ERROR_MS  optional, ms into the turn the error line appears
#   FAKE_CLAUDE_ERROR_IDLE optional, with an error line: fire the notify hook and
#                         wait there, as claude does when the provider refuses the
#                         turn: no stop for it, only the idle notification
#   FAKE_CLAUDE_REFUSED   optional, a recorded transcript entry: the turn ends the
#                         way that one did, with the refusal in its transcript and on
#                         the pane, and no hook at all for the minute a real one waits
#   FAKE_CLAUDE_EXIT_AT_START optional, exit with this status before printing or
#                         writing anything — a binary that dies during startup
#   FAKE_CLAUDE_DIE_MS    optional, ms into a turn the worker dies: it sleeps that
#                         long, prints "dying now" and leaves — no assistant
#                         entries, no hook
#   FAKE_CLAUDE_EXIT_CODE optional, status the FAKE_CLAUDE_DIE_MS death exits with
#                         (default 1)
#   FAKE_CLAUDE_DIE_ON    optional, substring a prompt must contain for the
#                         FAKE_CLAUDE_DIE_MS death to fire — so a worker can
#                         complete a turn before the turn it dies in. Unset,
#                         every turn dies.
#   FAKE_CLAUDE_LATE_FINAL_MS optional, ms after the Stop hook that the turn's
#                         final message lands, as real claude does: the hook
#                         fires with the previous message (text, then a tool
#                         use) last on disk, and the final message follows as
#                         one entry per content block, each carrying end_turn
#   FAKE_CLAUDE_ENV_PROBE optional, a path: at start, write one line per name in
#                         FAKE_CLAUDE_ENV_PROBE_NAMES, NAME=<sha256 of its value> or NAME=-
#                         when unset, so a test can see what reached the worker without
#                         the value itself landing in a file or on an argv
#   FAKE_CLAUDE_LATE_NO_TOOL optional, with FAKE_CLAUDE_LATE_FINAL_MS: answer without
#                         a tool, so the hook fires with only the prompt on disk
#   FAKE_CLAUDE_DIE_SIGNAL optional, signal the FAKE_CLAUDE_DIE_MS death dies by
#                         instead of exiting — stands in for a worker killed by
#                         someone else (tmux records the same wait status)
#   FAKE_CLAUDE_SIGN_IN   optional, a file: print it and wait there, as a CLI with no
#                         credentials opens on its sign-in screen and stays on it
#   FAKE_CLAUDE_LIMIT_FILE optional, a file: mid-turn the pane prints it and the
#                         notify hook fires, as claude shows its usage-limit
#                         dialog and waits there until killed
#   FAKE_CLAUDE_LIMIT_MS  optional, ms into the turn the limit dialog appears
#   FAKE_CLAUDE_NOTIFY_HOOK optional, exec this (notify.sh) when the dialog appears
#   FAKE_CLAUDE_BACKGROUND_CMD optional, a shell command the worker starts once,
#                         through `<shell> -c`, and leaves running across the turn
#                         as a background Bash tool call does (e.g. `sleep 30`)
#   FAKE_CLAUDE_NO_START_EVENT optional, 1 = never run the SessionStart hook the
#                         settings register, as when it cannot reach bind.sh (no
#                         jq): the worker's id is never bound
#   FAKE_CLAUDE_NESTED_HOOK optional, exec this (stop.sh) mid-turn under another
#                         session id: a CLI the worker started, holding the same
#                         UMBEL_* environment (jahala/umbel#118)
#   FAKE_CLAUDE_NESTED_SESSION_ID optional, that other session's id
#   FAKE_CLAUDE_NESTED_TRANSCRIPT optional, the transcript path in that payload
#   FAKE_CLAUDE_POST_NESTED_MS optional, ms the outer turn keeps running after
#                         the nested hook fired
#   FAKE_CLAUDE_IGNORE_FIRST_ENTER optional count of submitted prompts that start
#                         no turn, as when claude loses the submitting Enter after
#                         a paste and the text sits in its input box (umbel#121)
#   FAKE_CLAUDE_HOLD_ENTERS optional count of Enters ignored while the prompt sits
#                         in the input box, as 2.1.358 does when the submitting
#                         Enter lands during its startup; the next Enter takes it
#   FAKE_CLAUDE_NO_TURN_START optional, 1 = the turn runs and says so on the pane,
#                         but the UserPromptSubmit hook never reports: a hook that
#                         outlasts send's window on a loaded machine
#   FAKE_CLAUDE_NOTICE    optional, a recorded notice: the first prompt opens it, and
#                         goes in once Escape closes it. Any other key is a choice
#                         made for the person, and ends the fake
#   FAKE_CLAUDE_NOTICE_STUCK optional, 1 = no key closes that notice
#   FAKE_CLAUDE_ASK       optional, tool names with commas between: mid-turn show the
#                         permission dialog of each in turn, fire
#                         FAKE_CLAUDE_NOTIFY_HOOK and wait for the key that answers
#                         it, which starts no turn of its own
#   FAKE_CLAUDE_ASK_COMMAND optional, the command those dialogs ask about
#   FAKE_CLAUDE_USAGE     optional, a JSON usage object recorded on the turn's
#                         final assistant entry, as real claude records one
#   FAKE_CLAUDE_MODEL     optional, the model recorded on that entry
#   FAKE_CLAUDE_CLEAR_SESSION_ID optional, a session id: a /clear prompt starts a
#                         new session, as real claude does: a new id, SessionStart
#                         through the registered hook, and a new transcript file for
#                         every later turn (umbel#141)

set -euo pipefail

# Sleep for a whole number of milliseconds. Plain bash arithmetic: bc is not in
# every image the suite runs in (Debian slim lacks it).
sleep_ms() {
  sleep "$(printf '%d.%03d' "$(($1 / 1000))" "$(($1 % 1000))")"
}

# JSON-encode one string for a transcript line. jq ships with what umbel
# already requires; an interpreter is not, and may be missing (umbel#81).
json_str() {
  printf '%s' "$1" | jq -Rs .
}

# Dies before the main UI, like a real binary refused by its own startup (bad
# flag, missing auth). Nothing is printed and nothing is written, so the pane
# holds only what tmux puts there.
if [[ -n "${FAKE_CLAUDE_EXIT_AT_START:-}" ]]; then
  exit "${FAKE_CLAUDE_EXIT_AT_START}"
fi

if [[ -n "${FAKE_CLAUDE_SIGN_IN:-}" ]]; then
  cat "$FAKE_CLAUDE_SIGN_IN"
  exec sleep 600
fi

ERROR_LINE="${FAKE_CLAUDE_ERROR:-}"
if [[ -n "${FAKE_CLAUDE_ERROR_FILE:-}" ]]; then
  ERROR_LINE="$(cat "$FAKE_CLAUDE_ERROR_FILE")"
fi
ERROR_MS="${FAKE_CLAUDE_ERROR_MS:-0}"
ERROR_IDLE="${FAKE_CLAUDE_ERROR_IDLE:-}"

DELAY="${FAKE_CLAUDE_DELAY:-0}"
SUBAGENT_MS="${FAKE_CLAUDE_SUBAGENT_MS:-0}"
HANG_MS="${FAKE_CLAUDE_HANG_MS:-0}"
INFLIGHT_MS="${FAKE_CLAUDE_INFLIGHT_MS:-0}"
PANE_MS="${FAKE_CLAUDE_PANE_MS:-0}"
DIE_MS="${FAKE_CLAUDE_DIE_MS:-0}"
DIE_SIGNAL="${FAKE_CLAUDE_DIE_SIGNAL:-}"
DIE_ON="${FAKE_CLAUDE_DIE_ON:-}"
EXIT_CODE="${FAKE_CLAUDE_EXIT_CODE:-1}"
LATE_FINAL_MS="${FAKE_CLAUDE_LATE_FINAL_MS:-0}"
LATE_NO_TOOL="${FAKE_CLAUDE_LATE_NO_TOOL:-}"
BACKGROUND_CMD="${FAKE_CLAUDE_BACKGROUND_CMD:-}"
BACKGROUND_STARTED=''
SUBAGENT_WRITER_PID=''
PANE_PAINTER_PID=''

# A source that keeps moving has to outlive the turn's close: the Stop hook
# starts after the response is written, and on a loaded machine that start-up
# stretches past the idle threshold. A source that stops a cadence early leaves
# its tail still, so the idle net can beat the stop to the settle. These run
# until the turn's stop has fired; *_MS is how long the turn takes, not how long
# the source runs.
subagent_writer() {
  local dir="$1"
  local i=0
  while :; do
    printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"subagent step %d"}]}}\n' \
      "$i" >> "${dir}/agent-fake.jsonl"
    i=$((i + 1))
    sleep 0.3
  done
}

pane_painter() {
  local j=0
  while :; do
    echo "working ${j}"
    j=$((j + 1))
    sleep 0.5
  done
}

stop_movers() {
  local pid
  for pid in "$SUBAGENT_WRITER_PID" "$PANE_PAINTER_PID"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  SUBAGENT_WRITER_PID=''
  PANE_PAINTER_PID=''
}
trap stop_movers EXIT
SESSION_ID="${UMBEL_SESSION_ID:-fake-session}"
CLEAR_SESSION_ID="${FAKE_CLAUDE_CLEAR_SESSION_ID:-}"
NESTED_HOOK="${FAKE_CLAUDE_NESTED_HOOK:-}"
NESTED_SESSION_ID="${FAKE_CLAUDE_NESTED_SESSION_ID:-nested-session}"
NESTED_TRANSCRIPT="${FAKE_CLAUDE_NESTED_TRANSCRIPT:-}"
POST_NESTED_MS="${FAKE_CLAUDE_POST_NESTED_MS:-0}"
IGNORE_FIRST_ENTER="${FAKE_CLAUDE_IGNORE_FIRST_ENTER:-0}"
LIMIT_FILE="${FAKE_CLAUDE_LIMIT_FILE:-}"
LIMIT_MS="${FAKE_CLAUDE_LIMIT_MS:-0}"
NOTIFY_HOOK="${FAKE_CLAUDE_NOTIFY_HOOK:-}"
HOLD_ENTERS="${FAKE_CLAUDE_HOLD_ENTERS:-0}"
ASK_TOOL="${FAKE_CLAUDE_ASK:-}"
USAGE_JSON="${FAKE_CLAUDE_USAGE:-}"
USAGE_FIELDS=''
if [[ -n "$USAGE_JSON" ]]; then USAGE_FIELDS=",\"usage\":${USAGE_JSON}"; fi
MODEL_FIELDS=''
if [[ -n "${FAKE_CLAUDE_MODEL:-}" ]]; then
  MODEL_FIELDS=",\"model\":$(jq -n --arg m "$FAKE_CLAUDE_MODEL" '$m')"
fi

# umbel passes the hook config inline in --settings. This fake stands in for
# claude itself, so it honours the registered UserPromptSubmit hook exactly as
# the binary would: that hook is how send proves a submitted prompt started a
# turn.
SETTINGS_JSON=''
prev=''
for arg in "$@"; do
  if [[ "$prev" == "--settings" ]]; then SETTINGS_JSON="$arg"; fi
  prev="$arg"
done
TURN_START_HOOK=''
START_HOOK=''
PERMISSION_HOOK=''
if [[ -n "$SETTINGS_JSON" ]]; then
  TURN_START_HOOK=$(printf '%s' "$SETTINGS_JSON" | jq -r '.hooks.UserPromptSubmit[0].hooks[0].command // empty' 2>/dev/null || true)
  START_HOOK=$(printf '%s' "$SETTINGS_JSON" | jq -r '.hooks.SessionStart[0].hooks[0].command // empty')
  PERMISSION_HOOK=$(printf '%s' "$SETTINGS_JSON" | jq -r '.hooks.PermissionRequest[0].hooks[0].command // empty')
fi
if [[ "${FAKE_CLAUDE_NO_START_EVENT:-}" == "1" ]]; then START_HOOK=''; fi

# claude fires SessionStart at launch, before any prompt and before its
# transcript file exists (seen on 2.1.332), and again for each new session a
# /clear starts. The registered command carries its own arguments
# (`bind.sh rebind`), so it runs through a shell as claude runs it.
fire_session_start() {
  if [[ -n "$START_HOOK" ]]; then
    printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"SessionStart","source":"%s"}' \
      "${SESSION_ID}" "${JSONL_FILE}" "$(pwd)" "$1" | sh -c "$START_HOOK"
  fi
}

set_jsonl_file() {
  if [[ -n "${FAKE_CLAUDE_JSONL_DIR:-}" ]]; then
    mkdir -p "${FAKE_CLAUDE_JSONL_DIR}"
    JSONL_FILE="${FAKE_CLAUDE_JSONL_DIR}/${SESSION_ID}.jsonl"
  else
    ENCODED_CWD="$(echo -n "$(pwd)" | sed 's/[^a-zA-Z0-9]/-/g')"
    JSONL_FILE="${HOME}/.claude/projects/${ENCODED_CWD}/${SESSION_ID}.jsonl"
    mkdir -p "$(dirname "$JSONL_FILE")"
  fi
}
set_jsonl_file

if [[ -n "${FAKE_CLAUDE_ENV_PROBE:-}" ]]; then
  for n in ${FAKE_CLAUDE_ENV_PROBE_NAMES:-}; do
    if [[ -n "${!n+set}" ]]; then
      printf '%s=%s\n' "$n" "$(printf '%s' "${!n}" | shasum -a 256 | cut -c1-64)"
    else
      printf '%s=-\n' "$n"
    fi
  done > "$FAKE_CLAUDE_ENV_PROBE"
fi

# Touch the JSONL file immediately so discoverSessionJsonl can find it
touch "${JSONL_FILE}"

# The provider's start event binds the worker's own id before any turn runs.
fire_session_start startup

fire_hook() {
  if [[ -n "${FAKE_CLAUDE_HOOK:-}" && -x "${FAKE_CLAUDE_HOOK}" ]]; then
    # Mirror real claude's hook contract: payload with session_id, transcript_path,
    # cwd, hook_event_name on stdin. The stop.sh script extracts transcript_path
    # via jq. Use printf directly (no interpreter dependency) — values here are
    # internal and contain no characters that need JSON escaping.
    local cwd_now
    cwd_now="$(pwd)"
    local payload
    payload=$(printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"Stop"}' \
      "${SESSION_ID}" "${JSONL_FILE}" "${cwd_now}")
    printf '%s' "${payload}" | bash "${FAKE_CLAUDE_HOOK}"
  fi
  stop_movers
}

fire_turn_start() {
  if [[ -n "${TURN_START_HOOK:-}" ]]; then
    local cwd_now
    cwd_now="$(pwd)"
    printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"UserPromptSubmit"}' \
      "${SESSION_ID}" "${JSONL_FILE}" "${cwd_now}" | bash "${TURN_START_HOOK}"
  fi
}

write_turn() {
  local prompt="$1"
  local now
  now="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

  # The shell stays alive so the command remains a descendant of the worker, as
  # Claude Code's Bash tool keeps its shell for a background command. Started
  # once, so later turns still see it running until it ends.
  if [[ -z "$BACKGROUND_STARTED" && -n "$BACKGROUND_CMD" ]]; then
    BACKGROUND_STARTED=1
    bash -c "$BACKGROUND_CMD & wait" &
  fi

  # User message line
  printf '{"type":"human","message":{"role":"user","content":[{"type":"text","text":%s}]},"uuid":"u-%s","timestamp":"%s"}\n' \
    "$(json_str "$prompt")" \
    "$$" "$now" >> "$JSONL_FILE"

  if [[ -n "${FAKE_CLAUDE_REFUSED:-}" ]]; then
    jq -c '.timestamp = (now | strftime("%Y-%m-%dT%H:%M:%S.999Z"))' "$FAKE_CLAUDE_REFUSED" >> "$JSONL_FILE"
    jq -r '"  ⎿  " + .message.content[0].text' "$FAKE_CLAUDE_REFUSED"
    exec sleep 600
  fi

  # A failed request: claude prints the provider's error line and, when the
  # provider refuses the turn outright (out of credit), fires only the idle
  # notification and waits there. No stop follows, so the turn looks like an
  # idle worker unless the pane is read (umbel#129).
  if [[ -n "$ERROR_LINE" ]]; then
    if [[ "$ERROR_MS" -gt 0 ]]; then
      sleep_ms "$ERROR_MS"
    fi
    echo "$ERROR_LINE"
    if [[ -n "$ERROR_IDLE" ]]; then
      if [[ -n "$NOTIFY_HOOK" && -x "$NOTIFY_HOOK" ]]; then
        printf '{"session_id":"%s","hook_event_name":"Notification","notification_type":"idle_prompt","message":"Claude is waiting for your input"}' \
          "${SESSION_ID}" | bash "$NOTIFY_HOOK"
      fi
      exec sleep 600
    fi
  fi

  # One dialog per tool, the next one up the moment the last is answered. A
  # dialog acts on a single key, as 2.1.358's does: a digit picks that option, an
  # Enter takes the highlighted one. PermissionRequest names the tool and what it
  # wants as the dialog opens. The Notification follows when nobody has answered
  # (6 s later on the real one), and names neither.
  if [[ -n "$ASK_TOOL" ]]; then
    local tool answer reminder
    for tool in ${ASK_TOOL//,/ }; do
      jq -cn --arg id "$SESSION_ID" --arg tool "$tool" --arg command "${FAKE_CLAUDE_ASK_COMMAND:-touch a-file}" \
        '{session_id: $id, hook_event_name: "PermissionRequest", tool_name: $tool, tool_input: {command: $command}}' |
        bash -c "${PERMISSION_HOOK:-cat >/dev/null}"
      sleep_ms "${FAKE_CLAUDE_DIALOG_MS:-0}"
      printf ' %s command\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n' "$tool"
      {
        sleep 1
        printf '{"session_id":"%s","hook_event_name":"Notification","notification_type":"permission_prompt","message":"Claude needs your permission"}' \
          "${SESSION_ID}" | bash "$NOTIFY_HOOK"
      } </dev/null &
      reminder=$!
      IFS= read -rsn1 answer
      kill "$reminder" 2>/dev/null || true
      printf '\033[2J\033[H%s answered: %s\n' "$tool" "${answer:-Enter}"
    done
  fi

  # The account's usage limit: claude prints the dialog and waits there, firing
  # the Notification hook it uses for any other input wait (umbel#75).
  if [[ -n "$LIMIT_FILE" ]]; then
    if [[ "$LIMIT_MS" -gt 0 ]]; then
      sleep_ms "$LIMIT_MS"
    fi
    cat "$LIMIT_FILE"
    if [[ -n "$NOTIFY_HOOK" && -x "$NOTIFY_HOOK" ]]; then
      printf '{"session_id":"%s","hook_event_name":"Notification","notification_type":"idle_prompt","message":"Claude is waiting for your input"}' \
        "${SESSION_ID}" | bash "$NOTIFY_HOOK"
    fi
    exec sleep 600
  fi

  # A request goes out: real claude writes an api-request entry as it sends,
  # then nothing at all until the answer arrives, however long that takes.
  if [[ "$INFLIGHT_MS" -gt 0 ]]; then
    printf '{"type":"api-request","timestamp":"%s","querySource":"repl_main_thread","params":{"model":"fake"}}\n' \
      "$now" >> "$JSONL_FILE"
    sleep_ms "$INFLIGHT_MS"
  fi

  # Dies mid-turn: nothing more on the transcript, no hook, so the only record
  # of the death is the pane and the status tmux keeps with it. The last line is
  # printed at the moment of death, after the sleep, so a snapshot taken from
  # the dead pane can be told apart from one sampled earlier while it was alive.
  if [[ "$DIE_MS" -gt 0 && ( -z "$DIE_ON" || "$prompt" == *"$DIE_ON"* ) ]]; then
    sleep_ms "$DIE_MS"
    echo "dying now"
    if [[ -n "$DIE_SIGNAL" ]]; then
      kill -s "$DIE_SIGNAL" $$
      sleep 10
    fi
    exit "$EXIT_CODE"
  fi

  # Real claude keeps a subagent's transcript beside the session's:
  # <dir>/<session>/subagents/agent-<id>.jsonl
  if [[ "$SUBAGENT_MS" -gt 0 ]]; then
    local subagent_dir="${JSONL_FILE%.jsonl}/subagents"
    mkdir -p "$subagent_dir"
    if [[ -z "$SUBAGENT_WRITER_PID" ]]; then
      subagent_writer "$subagent_dir" &
      SUBAGENT_WRITER_PID=$!
    fi
    sleep_ms "$SUBAGENT_MS"
  fi

  if [[ "$HANG_MS" -gt 0 ]]; then
    sleep_ms "$HANG_MS"
  fi

  if [[ "$PANE_MS" -gt 0 ]]; then
    if [[ -z "$PANE_PAINTER_PID" ]]; then
      pane_painter &
      PANE_PAINTER_PID=$!
    fi
    sleep_ms "$PANE_MS"
  fi

  # Sleep if requested
  if [[ "$DELAY" -gt 0 ]]; then
    sleep_ms "$DELAY"
  fi

  if [[ "$LATE_FINAL_MS" -gt 0 && -n "$LATE_NO_TOOL" ]]; then
    fire_hook
    sleep_ms "$LATE_FINAL_MS"
    printf '{"type":"assistant","message":{"id":"m-final-%s","role":"assistant","content":[{"type":"thinking","thinking":"done"}],"stop_reason":"end_turn"},"timestamp":"%s"}\n' \
      "$$" "$now" >> "$JSONL_FILE"
    printf '{"type":"assistant","message":{"id":"m-final-%s","role":"assistant","content":[{"type":"text","text":%s}],"stop_reason":"end_turn"},"timestamp":"%s"}\n' \
      "$$" "$(json_str "Response to: $prompt")" "$now" >> "$JSONL_FILE"
    return
  fi

  if [[ "$LATE_FINAL_MS" -gt 0 ]]; then
    printf '{"type":"assistant","message":{"id":"m-prev-%s","role":"assistant","content":[{"type":"text","text":"Running the full check."}],"stop_reason":"tool_use"},"timestamp":"%s"}\n' \
      "$$" "$now" >> "$JSONL_FILE"
    printf '{"type":"assistant","message":{"id":"m-prev-%s","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"true"}}],"stop_reason":"tool_use"},"timestamp":"%s"}\n' \
      "$$" "$now" >> "$JSONL_FILE"
    printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]},"timestamp":"%s"}\n' \
      "$now" >> "$JSONL_FILE"
    fire_hook
    sleep_ms "$LATE_FINAL_MS"
    printf '{"type":"assistant","message":{"id":"m-final-%s","role":"assistant","content":[{"type":"thinking","thinking":"done"}],"stop_reason":"end_turn"},"timestamp":"%s"}\n' \
      "$$" "$now" >> "$JSONL_FILE"
    printf '{"type":"assistant","message":{"id":"m-final-%s","role":"assistant","content":[{"type":"text","text":%s}],"stop_reason":"end_turn"},"timestamp":"%s"}\n' \
      "$$" "$(json_str "Response to: $prompt")" "$now" >> "$JSONL_FILE"
    return
  fi

  # Partial assistant entry (no stop_reason)
  printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Thinking..."}],"stop_reason":null},"uuid":"a1-%s","timestamp":"%s"}\n' \
    "$$" "$now" >> "$JSONL_FILE"

  # A CLI the worker started finishes its own turn here. It inherited UMBEL_*
  # and fires the same hook script under its own session id (umbel#118).
  if [[ -n "$NESTED_HOOK" && -x "$NESTED_HOOK" ]]; then
    printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"Stop"}' \
      "${NESTED_SESSION_ID}" "${NESTED_TRANSCRIPT}" "$(pwd)" | bash "$NESTED_HOOK"
    if [[ "$POST_NESTED_MS" -gt 0 ]]; then
      sleep_ms "$POST_NESTED_MS"
    fi
  fi

  # Final assistant entry with end_turn
  printf '{"type":"assistant","message":{"id":"m-final-%s","role":"assistant"%s%s,"content":[{"type":"text","text":%s}],"stop_reason":"end_turn"},"uuid":"a2-%s","timestamp":"%s"}\n' \
    "$$" "$MODEL_FIELDS" "$USAGE_FIELDS" \
    "$(json_str "Response to: $prompt")" \
    "$$" "$now" >> "$JSONL_FILE"

  fire_hook
}

# The empty input box claude's readyMatch waits for.
RULE='────────────────────────────────────────'
printf '%s\n❯ \n%s\n  ? for shortcuts (fake-claude ready)\n' "$RULE" "$RULE"

# Read prompts from stdin in a loop; write a turn per line; exit on /exit or EOF
while IFS= read -r line || [[ -n "${line:-}" ]]; do
  [[ "${line:-}" == "/exit" ]] && exit 0
  # The TUI took the text but lost the Enter: no turn starts, and the prompt
  # stays in the input box. Modelled by dropping the submitted line.
  if [[ "$IGNORE_FIRST_ENTER" -gt 0 ]]; then
    IGNORE_FIRST_ENTER=$((IGNORE_FIRST_ENTER - 1))
    continue
  fi
  # The prompt stays in the input box, drawn between two rules as 2.1.358 draws
  # it, until an Enter past the ignored ones takes it.
  while [[ "$HOLD_ENTERS" -gt 0 ]]; do
    printf '%s\n❯ %s\n%s\n  ⏵⏵ auto mode on\n' "$RULE" "$line" "$RULE"
    HOLD_ENTERS=$((HOLD_ENTERS - 1))
    IFS= read -r _
  done
  if [[ -n "${FAKE_CLAUDE_NOTICE:-}" ]]; then
    cat "$FAKE_CLAUDE_NOTICE"
    if [[ "${FAKE_CLAUDE_NOTICE_STUCK:-}" == "1" ]]; then exec sleep 600; fi
    IFS= read -rsn1 key
    if [[ "$key" != $'\e' ]]; then echo "a choice was made"; exit 1; fi
    printf '\033[2J\033[H'
    FAKE_CLAUDE_NOTICE=''
  fi
  # A /clear starts a new session: claude mints a new id, fires SessionStart
  # (bind.sh rebind, umbel#118), and writes every later turn to a new
  # transcript, leaving the previous one untouched (umbel#141).
  if [[ "${line:-}" == "/clear" && -n "$CLEAR_SESSION_ID" ]]; then
    SESSION_ID="$CLEAR_SESSION_ID"
    set_jsonl_file
    touch "${JSONL_FILE}"
    fire_session_start clear
    continue
  fi
  if [[ "${FAKE_CLAUDE_NO_TURN_START:-}" == "1" ]]; then
    printf '✶ Infusing…\n%s\n❯ \n%s\n  ⏵⏵ auto mode on · esc to interrupt\n' "$RULE" "$RULE"
  else
    fire_turn_start
  fi
  write_turn "${line:-}"
done
