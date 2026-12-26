#!/usr/bin/env bash
# usage: bind.sh [rebind]
# Records the session id of the CLI the worker runs, which is what lets the other hooks
# tell the worker's own events from those of a CLI it started. Every provider's start
# event carries it: SessionStart for claude, codex and gemini, the plugin's first event
# for opencode.
#
# The first one wins: the binding exists before any prompt, and replacing it later would
# hand the worker's identity to whatever ran last. `rebind` replaces it, for a CLI whose
# start event only the worker can fire. A claude the worker starts has no umbel settings,
# so every claude SessionStart is the worker's own, and /clear gives the worker a new id
# that must keep counting. The same payload names the transcript, so a read mid-turn
# needs no stop to have found it (umbel#68).
set -euo pipefail
# shellcheck source=lib.sh
. "${BASH_SOURCE[0]%/*}/lib.sh"
if [ "${1:-}" != rebind ] && [ -f "$events/worker-session" ]; then exit 0; fi
read_payload
session=''
if has_jq; then session=$(field session_id); fi
if [ -n "$session" ]; then
  printf '%s' "$session" | write_event worker-session
  log_event bind
fi
record_transcript
