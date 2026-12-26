#!/usr/bin/env bash
# The worker's turn ended. claude, codex and gemini send it as JSON on stdin, and all
# three name the transcript. That is recorded first: a waiter that sees events/stop
# move is then sure to find the path.
set -euo pipefail
# shellcheck source=lib.sh
. "${BASH_SOURCE[0]%/*}/lib.sh"
read_payload
only_for_this_worker
record_transcript
touch "$events/stop"
log_event stop
