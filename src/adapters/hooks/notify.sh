#!/usr/bin/env bash
# The worker needs a person: a permission prompt, a question, or it sits idle. Adds one
# JSON line to events/notification. Added, never overwritten, so a permission prompt is
# not lost to a later idle ping. core/notification.ts reads the newest line.
set -euo pipefail
# shellcheck source=lib.sh
. "${BASH_SOURCE[0]%/*}/lib.sh"
read_payload
only_for_this_worker

asked="$events/notification"

# claude's StopFailure comes here too: its provider refused the turn (umbel#207). One
# with an agent_id is a subagent's, and ended that turn alone.
is_a_subagents_refusal() {
  printf '%s' "$payload" |
    jq -e '.hook_event_name == "StopFailure" and .agent_id != null' >/dev/null 2>&1
}

# claude's permission_prompt that follows an unanswered PermissionRequest is the same
# prompt again, saying less. The idle_prompt a minute after a refused turn says only
# that claude waits.
is_a_repeat() {
  [ -f "$asked" ] && [ ! "$events/sent" -nt "$asked" ] && [ ! "$events/stop" -nt "$asked" ] || return 1
  # shellcheck disable=SC2016 # $latest is jq's.
  printf '%s' "$payload" | jq -e --arg latest "$(tail -n 1 "$asked")" '
    [.notification_type, ($latest | fromjson | .hook_event_name)]
    | . == ["permission_prompt", "PermissionRequest"] or . == ["idle_prompt", "StopFailure"]
  ' >/dev/null 2>&1
}

# Of a tool's input only what is short is kept: a Write holds a whole file.
entry() {
  printf '%s' "$payload" | jq -c '{
    ts: (now * 1000 | floor),
    hook_event_name: (.hook_event_name // null),
    notification_type: (.notification_type // null),
    message: (.message // (select(.hook_event_name == "StopFailure") | .last_assistant_message) // null),
    error: (.error // null),
    tool_name: (.tool_name // null),
    tool_input: (
      .tool_input
      | if type == "object" then with_entries(select(.value | tostring | length <= 4000)) else null end
    )
  }' 2>/dev/null || true
}

if has_jq; then
  if is_a_subagents_refusal || is_a_repeat; then exit 0; fi
  line=$(entry)
  # When the text cannot be redacted the line goes in without it: the caller must
  # still hear of the prompt.
  kept=$(printf '%s' "$line" | "$UMBEL_STATE/hooks/redact.sh" 2>/dev/null) ||
    kept=$(printf '%s' "$line" | jq -c '.message = null | .tool_input = null' 2>/dev/null || true)
  if [ -n "$kept" ]; then printf '%s\n' "$kept" >>"$asked"; fi
else
  printf '{"ts":%s}\n' "$(($(date +%s) * 1000))" >>"$asked"
fi
log_event notify
