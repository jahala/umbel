#!/usr/bin/env bash
# The CLI took a submitted prompt and a turn began. claude's UserPromptSubmit and
# gemini's BeforeAgent fire it, so `send` can prove the prompt landed instead of
# trusting that the keys reached the input box. claude's fires at once even for a
# prompt queued onto a turn already running (2.1.306). `send` reads this file's mtime
# before it types.
set -euo pipefail
# shellcheck source=lib.sh
. "${BASH_SOURCE[0]%/*}/lib.sh"
read_payload
only_for_this_worker
touch "$events/turn-start"
log_event turn-start
