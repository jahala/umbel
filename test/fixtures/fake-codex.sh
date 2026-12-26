#!/usr/bin/env bash
# Fake `codex` binary for e2e tests.
# Env vars:
#   UMBEL_SESSION_ID       (passed by umbel at spawn time)
#   FAKE_CODEX_DELAY       optional, ms to sleep before responding (default 0)
#   FAKE_CODEX_JSONL_DIR   optional, write JSONL here instead of $CODEX_HOME/sessions/...
#   FAKE_CODEX_RETRY_LINE  optional, print this error line on a prompt and stay still for
#                          5 s, as codex does between retries, then run the turn
#   FAKE_CODEX_FAILED_TURN optional, a recorded rollout: the first prompt ends the way
#                          that one did, with an error in its transcript and no hook
#   FAKE_CODEX_SWALLOW_ENTERS optional, N = on a prompt print codex's pasted-input placeholder
#                          and swallow N further Enters (empty stdin lines) before the turn starts
#   FAKE_CODEX_STDIN_LOG   optional, append every stdin line read here (one line per read)
#   FAKE_CODEX_STARTUP     optional, 0154 = render codex 0.154.0's recorded startup with
#                          its timings, trust dialog included, before reading prompts;
#                          0154-fresh = its startup in a directory it has never seen, with
#                          an update pending: the update dialog, then the trust dialog
#                          unless argv trusts the directory, then the update banner
#   FAKE_CODEX_REFUSE_TRUST optional, 1 = ignore a trust override on argv
#   FAKE_CODEX_START_ERROR optional, a file whose text codex prints as it exits 1 at startup;
#                          the first FAKE_CODEX_START_FAILS starts in this CODEX_HOME do so.
#                          Every start adds a line to $CODEX_HOME/starts

set -euo pipefail

# `codex delete --force <id>`, as 0.154.0 answers it: the rollout goes, and an id
# it does not know is an error.
if [[ "${1:-}" == delete && "${2:-}" == --force ]]; then
  rollout=$(find "$CODEX_HOME/sessions" -name "rollout-*-$3.jsonl")
  if [[ -z "$rollout" || -e "$CODEX_HOME/refuse-$3" ]]; then
    echo "Error: failed to delete session" >&2
    exit 1
  fi
  mv "$rollout" "$CODEX_HOME/deleted-$3"
  # Seen on 0.154.0: the rollout and its database row are gone, and it still fails.
  if [[ -e "$CODEX_HOME/fail-after-$3" ]]; then
    echo "Error: failed to delete session" >&2
    exit 1
  fi
  echo "Deleted session $3."
  exit 0
fi

if [[ -n "${FAKE_CODEX_START_ERROR:-}" ]]; then
  echo start >> "$CODEX_HOME/starts"
  if (($(wc -l < "$CODEX_HOME/starts") <= FAKE_CODEX_START_FAILS)); then
    cat "$FAKE_CODEX_START_ERROR" >&2
    exit 1
  fi
fi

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

DELAY="${FAKE_CODEX_DELAY:-0}"
RETRY_LINE="${FAKE_CODEX_RETRY_LINE:-}"
SWALLOW_ENTERS="${FAKE_CODEX_SWALLOW_ENTERS:-}"
FAILED_TURN="${FAKE_CODEX_FAILED_TURN:-}"
STDIN_LOG="${FAKE_CODEX_STDIN_LOG:-}"
STARTUP="${FAKE_CODEX_STARTUP:-}"
# codex mints its own id for every session, whatever umbel called the worker.
SESSION_ID="fake-$$-${RANDOM}${RANDOM}"
START_HOOK=''
STOP_HOOK=''
if [[ -f "${CODEX_HOME:-}/hooks.json" ]]; then
  START_HOOK=$(jq -r '.hooks.SessionStart[0].hooks[0].command // empty' "${CODEX_HOME}/hooks.json")
  STOP_HOOK=$(jq -r '.hooks.Stop[0].hooks[0].command // empty' "${CODEX_HOME}/hooks.json")
fi

if [[ -n "${FAKE_CODEX_JSONL_DIR:-}" ]]; then
  mkdir -p "${FAKE_CODEX_JSONL_DIR}"
  JSONL_FILE="${FAKE_CODEX_JSONL_DIR}/${SESSION_ID}.jsonl"
else
  CODEX_HOME="${CODEX_HOME:-${HOME}/.codex}"
  DATE_PATH="$(date -u +"%Y/%m/%d")"
  TS_PREFIX="$(date -u +"%Y-%m-%dT%H-%M-%S")"
  mkdir -p "${CODEX_HOME}/sessions/${DATE_PATH}"
  JSONL_FILE="${CODEX_HOME}/sessions/${DATE_PATH}/rollout-${TS_PREFIX}-${SESSION_ID}.jsonl"
fi

# session_meta: first line of every Codex rollout file (RolloutLine convention).
NOW="$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")"
printf '{"timestamp":"%s","type":"session_meta","payload":{"id":"%s","timestamp":"%s","cwd":"%s","originator":"fake-codex","cli_version":"0.0.0-test","model_provider":"openai"}}\n' \
  "${NOW}" "${SESSION_ID}" "${NOW}" "$(pwd)" > "${JSONL_FILE}"

fire_hook() {
  if [[ -n "$STOP_HOOK" ]]; then
    # Mirror Codex's Stop hook payload (stop.command.input.schema.json).
    # stop.sh extracts transcript_path via jq. Values are test-internal;
    # no characters needing JSON escaping appear in paths or session IDs.
    # ASSUMPTION: turn_id is required — synthesised as a random UUID here.
    local cwd_now turn_id payload
    cwd_now="$(pwd)"
    turn_id="$(dd if=/dev/urandom bs=16 count=1 2>/dev/null | od -An -tx1 | tr -d ' \n' | sed 's/\(.\{8\}\)\(.\{4\}\)\(.\{4\}\)\(.\{4\}\)\(.\{12\}\)/\1-\2-\3-\4-\5/')"
    payload=$(printf \
      '{"session_id":"%s","turn_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"Stop","model":"o4-mini","permission_mode":"default","stop_hook_active":false,"last_assistant_message":null}' \
      "${SESSION_ID}" "${turn_id}" "${JSONL_FILE}" "${cwd_now}")
    printf '%s' "${payload}" | sh -c "$STOP_HOOK"
  fi
}

# codex 0.154.0 fires SessionStart as the first turn starts, with the rollout
# already on disk and named in the payload.
fire_session_start() {
  [[ -n "$START_HOOK" ]] || return 0
  printf '{"session_id":"%s","transcript_path":"%s","cwd":"%s","hook_event_name":"SessionStart","source":"startup"}' \
    "${SESSION_ID}" "${JSONL_FILE}" "$(pwd)" | sh -c "$START_HOOK"
  START_HOOK=''
}

write_turn() {
  local prompt="$1"
  local now response
  fire_session_start
  now="$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")"
  response="Response to: ${prompt}"
  [[ "$DELAY" -gt 0 ]] && sleep_ms "$DELAY"

  # response_item: model-visible user message (OpenAI Responses API envelope).
  printf '{"timestamp":"%s","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":%s}]}}\n' \
    "${now}" "$(json_str "$prompt")" \
    >> "${JSONL_FILE}"

  # event_msg/user_message: human-readable copy of the user turn.
  printf '{"timestamp":"%s","type":"event_msg","payload":{"type":"user_message","message":%s}}\n' \
    "${now}" "$(json_str "$prompt")" \
    >> "${JSONL_FILE}"

  # event_msg/agent_message: the assistant response (what parseTranscript reads).
  printf '{"timestamp":"%s","type":"event_msg","payload":{"type":"agent_message","message":%s}}\n' \
    "${now}" "$(json_str "$response")" \
    >> "${JSONL_FILE}"

  # event_msg/task_complete: wire name for EventMsg::TurnComplete.
  printf '{"timestamp":"%s","type":"event_msg","payload":{"type":"task_complete","usage":{"input_tokens":5,"cached_input_tokens":0,"output_tokens":4}}}\n' \
    "${now}" >> "${JSONL_FILE}"

  fire_hook
}

# The recorded lines with the time they are written now: umbel compares it with
# the time of its own send.
fail_turn() {
  fire_session_start
  jq -c '.timestamp = (now | strftime("%Y-%m-%dT%H:%M:%S.999Z"))' "$FAILED_TURN" >> "${JSONL_FILE}"
  FAILED_TURN=''
}

log_stdin() {
  [[ -n "$STDIN_LOG" ]] && printf '%s\n' "$1" >> "$STDIN_LOG"
  return 0
}

# codex reads its tty raw, so typed input and Enters are never echoed; keeping the
# echo would print a row per swallowed Enter below the placeholder, and would
# shift the trust dialog the startup erases in place.
if [[ -n "$SWALLOW_ENTERS" || -n "$STARTUP" ]]; then
  stty -echo 2>/dev/null || true
fi

# codex 0.154.0 in a directory it has never seen, with an update pending (probed
# 2026-09-24, jahala/umbel#112). The update dialog comes first; its default is
# "Update now", so only Down then Enter ("Skip") gets past it. The screen is then
# repainted, which leaves the dialog in tmux scrollback. The trust dialog follows
# unless the directory is trusted by a `-c projects={...}` override naming its
# real path; its second option is "No, quit", so a Down there ends codex with
# status 0. The ready screen carries the update notice as a banner.
if [[ "$STARTUP" == "0154-fresh" ]]; then
  trust_override="projects={\"$(pwd -P)\"={trust_level=\"trusted\"}}"
  trusted=0
  prev=''
  for arg in "$@"; do
    [[ "$prev" == "-c" && "$arg" == "$trust_override" ]] && trusted=1
    prev="$arg"
  done
  [[ "${FAKE_CODEX_REFUSE_TRUST:-}" == "1" ]] && trusted=0

  cat <<'EOF'
╭───────────────────────────────────────╮
│ >_ OpenAI Codex (v0.154.0)            │
│                                       │
│ model:     loading   /model to change │
╰───────────────────────────────────────╯
› Ask Codex to do anything
  ✨ Update available! 0.154.0 -> 0.156.1
  Release notes: https://github.com/openai/codex/releases/latest
› 1. Update now (runs `npm install -g @openai/codex`)
  2. Skip
  3. Skip until next version
  Press enter to continue
EOF
  IFS= read -r answer || true
  log_stdin "${answer:-}"
  [[ "${answer:-}" == $'\033[B' ]] || exit 1
  printf '\033[H\033[2J'

  if [[ "$trusted" != "1" ]]; then
    cat <<EOF
> You are in $(pwd -P)
  Do you trust the contents of this directory? Working with untrusted contents
  comes with higher risk of prompt injection. Trusting the directory allows
  project-local config, hooks, and exec policies to load.
› 1. Yes, continue
  2. No, quit
  Press enter to continue
EOF
    IFS= read -r answer || true
    log_stdin "${answer:-}"
    [[ "${answer:-}" == *$'\033[B'* ]] && exit 0
    printf '\033[H\033[2J'
  fi

  cat <<'EOF'
╭─────────────────────────────────────────────────╮
│ ✨ Update available! 0.154.0 -> 0.156.1         │
│ Run npm install -g @openai/codex to update.     │
╰─────────────────────────────────────────────────╯
╭───────────────────────────────────────╮
│ >_ OpenAI Codex (v0.154.0)            │
│                                       │
│ model:     gpt-6-astra                │
╰───────────────────────────────────────╯
EOF
fi

# The startup codex 0.154.0 rendered under umbel (test/fixtures/codex-0.154-startup.txt):
# the banner with the model still loading, a second later the full banner with the
# Tip and the usage-limit line, a second after that the trust dialog, which holds
# until an Enter. The idle prompt line is on the pane from the first frame, so a
# readiness check that does not wait for the screen to settle returns too early.
if [[ "$STARTUP" == "0154" ]]; then
  cat <<'EOF'
╭───────────────────────────────────────╮
│ >_ OpenAI Codex (v0.154.0)            │
│                                       │
│ model:     loading   /model to change │
│ directory: loading                    │
╰───────────────────────────────────────╯
› Ask Codex to do anything
  ? for shortcuts
EOF
  sleep 1
  cat <<'EOF'
╭────────────────────────────────────────────────────╮
│ >_ OpenAI Codex (v0.154.0)                         │
│                                                    │
│ model:       gpt-6-astra   /model to change        │
│ directory:   /private/tmp/umbel-codex-probe-HOJKN6 │
│ permissions: YOLO mode                             │
╰────────────────────────────────────────────────────╯
  Tip: New Use /fast to enable our fastest inference with increased plan usage.
• You have 3 usage limit resets available. Run /usage to use one.
› Ask Codex to do anything
EOF
  sleep 1
  cat <<'EOF'
> You are in /private/tmp/umbel-codex-probe-HOJKN6
  Do you trust the contents of this directory? Working with untrusted contents
  comes with higher risk of prompt injection. Trusting the directory allows
  project-local config, hooks, and exec policies to load.
› 1. Yes, continue
  2. No, quit
  Press enter to continue
EOF
  IFS= read -r answer || true
  log_stdin "${answer:-}"
  # Erased in place (cursor up, erase to end): a screen clear would push the dialog
  # into tmux scrollback, where capture-pane still reads it.
  printf '\033[7A\033[J'
fi

# The loaded banner's model line, then the idle prompt line: codex's readyMatch
# waits for the prompt line below a banner that names its model.
echo "│ model:       fake-model   /model to change │"
echo "› Ask Codex to do anything"

# Read prompts from stdin in a loop; write a turn per line; exit on /exit or EOF.
while IFS= read -r line || [[ -n "${line:-}" ]]; do
  log_stdin "${line:-}"
  [[ "${line:-}" == "/exit" ]] && exit 0
  if [[ -n "$SWALLOW_ENTERS" ]]; then
    # codex holds a paste as a placeholder in the input box until an Enter takes it;
    # once the turn starts the box is redrawn and the placeholder is gone.
    # Redrawn in place (cursor up, erase to end): a screen clear would push the
    # placeholder into tmux scrollback, where capture-pane still reads it.
    echo "› [Pasted Content ${#line} chars]"
    for ((i = 0; i < SWALLOW_ENTERS; i++)); do
      IFS= read -r enter || true
      log_stdin "${enter:-}"
    done
    printf '\033[1A\033[J'
    echo "• Working"
  fi
  if [[ -n "$RETRY_LINE" ]]; then
    echo "$RETRY_LINE"
    sleep 5
  fi
  if [[ -n "$FAILED_TURN" ]]; then
    fail_turn
    continue
  fi
  write_turn "${line:-}"
done
