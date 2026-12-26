# shellcheck shell=bash
# What the hook scripts share. Each names its session's directory and reads the
# CLI's JSON payload from stdin.
state="${UMBEL_STATE:?}/sessions/${UMBEL_SESSION_ID:?}"
events="$state/events"

# Without jq a payload cannot be read, and a hook still says that something happened.
has_jq() { command -v jq >/dev/null 2>&1; }

read_payload() {
  mkdir -p "$events"
  payload=$(cat || true)
}

# The text of one field, or nothing.
field() { printf '%s' "$payload" | jq -r ".$1 // empty" 2>/dev/null || true; }

# One line for `umbel logs`.
log_event() { printf '%s %s\n' "$(date +%s%N)" "$1" >>"$events/log"; }

# Renamed into place, so a reader never sees half a value.
write_event() {
  cat >"$events/.$1.tmp.$$"
  mv -f "$events/.$1.tmp.$$" "$events/$1"
}

# A hook event belongs to the worker only when it carries the id bound at startup
# (umbel#118). A CLI the worker starts inherits UMBEL_STATE and UMBEL_SESSION_ID, so
# its own end of turn would otherwise fire the worker's stop. The id is the
# provider's session id, which its start event binds through bind.sh. Once bound, an
# event that carries no id is refused too: it cannot be shown to be the worker's own
# (umbel#160). With nothing bound every event counts, and so it does without jq, so a
# machine without jq never silences a worker. agy's stream wrapper sends no id and
# never binds.
only_for_this_worker() {
  local bound
  bound=$(cat "$events/worker-session" 2>/dev/null || true)
  if [ -n "$bound" ] && has_jq && [ "$(field session_id)" != "$bound" ]; then exit 0; fi
}

# Every payload names the transcript the session writes. One without it leaves the
# last.
record_transcript() {
  local transcript=''
  if has_jq; then transcript=$(field transcript_path); fi
  if [ -n "$transcript" ]; then printf '%s\n' "$transcript" | write_event transcript-path; fi
}
