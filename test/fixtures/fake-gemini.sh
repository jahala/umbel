#!/usr/bin/env bash
# shellcheck disable=SC2016 # The $names in single quotes are jq's.
# Fake `gemini`, in the shape recorded from 0.46.0 (test/fixtures/gemini). It shows
# the input box, writes gemini's session records, and runs the hooks named in the
# settings file GEMINI_CLI_SYSTEM_DEFAULTS_PATH points at. Like the real one, it
# never runs a hook from <cwd>/.gemini/settings.json.
#   FAKE_GEMINI_TRANSCRIPT_DIR  where the session file goes
#   FAKE_GEMINI_DELAY           optional, whole ms a turn takes
#   FAKE_GEMINI_START_S         optional, whole seconds between showing the input box
#                               and taking prompts; what is typed meanwhile is lost
#   FAKE_GEMINI_REFUSE          optional, the message the API refuses every turn with
set -euo pipefail

SESSION_ID="fake-gemini-$$"
JSONL_FILE="${FAKE_GEMINI_TRANSCRIPT_DIR:?}/session-${SESSION_ID}.jsonl"
mkdir -p "$FAKE_GEMINI_TRANSCRIPT_DIR"
DELAY="${FAKE_GEMINI_DELAY:-0}"
TURN=0

record() {
  jq -cn "$@" >> "$JSONL_FILE"
}

fire_hook() {
  local command
  command="$(jq -r --arg event "$1" '.hooks[$event][0].hooks[0].command // empty' \
    "${GEMINI_CLI_SYSTEM_DEFAULTS_PATH:?}")"
  [[ -n "$command" ]] || return 0
  jq -cn --arg id "$SESSION_ID" --arg path "$JSONL_FILE" --arg event "$1" \
    '{session_id: $id, transcript_path: $path, hook_event_name: $event}' | bash -c "$command"
}

input_box() {
  printf ' >   Type your message or @path/to/file\n'
}

turn() {
  local prompt="$1"
  TURN=$((TURN + 1))
  fire_hook BeforeAgent
  record --arg id "u$TURN" --arg text "$prompt" '{id: $id, type: "user", content: [{text: $text}]}'
  sleep "$(printf '%d.%03d' "$((DELAY / 1000))" "$((DELAY % 1000))")"
  if [[ -n "${FAKE_GEMINI_REFUSE:-}" ]]; then
    record --arg id "e$TURN" --arg message "$FAKE_GEMINI_REFUSE" \
      '{id: $id, type: "error", content: "[API Error: \({error: {code: 400, message: $message}} | tojson)]"}'
  else
    record --arg id "g$TURN" --arg text "Response to: $prompt" \
      '{id: $id, type: "gemini", content: $text, tokens: {input: 5, output: 4, cached: 0}, model: "fake"}'
  fi
  fire_hook AfterAgent
  input_box
}

record --arg id "$SESSION_ID" '{sessionId: $id, projectHash: "fake", kind: "main"}'
input_box
READY_AT=$((SECONDS + ${FAKE_GEMINI_START_S:-0}))
while [[ $SECONDS -lt $READY_AT ]]; do
  read -r -t 1 _ || true
done
fire_hook SessionStart
while IFS= read -r line; do
  [[ "$line" == "/exit" ]] && exit 0
  turn "$line"
done
