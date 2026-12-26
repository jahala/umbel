#!/usr/bin/env bash
# usage: stream.sh TRANSCRIPT TURN_END_PREFIX STOP_HOOK BIN [ARG...]
# Runs a worker that speaks a line protocol (umbel#113), and keeps what it prints as its
# transcript.
#
# Each line is redacted and added to the transcript, then shown on the pane as it came.
# One that cannot be redacted is left out of the transcript. So is a text_delta: it is a
# piece of the answer, a secret can be cut in two by it, and the turn's result carries the
# answer whole. A line that opens with the turn-end prefix runs the stop hook, so the stop
# always follows the turn's last line on disk.
#
# pipefail keeps the worker's own exit status for launch.sh to record.
set -o pipefail
transcript=$1
marker=$2
stop=$3
shift 3
# A canonical tty on macOS holds a line to 1024 bytes, and send types a prompt as one.
stty -icanon -echo 2>/dev/null
"$@" | while IFS= read -r line || [ -n "$line" ]; do
  case $line in
    *'"text_delta":'*) ;;
    *)
      if kept=$(printf '%s' "$line" | "$UMBEL_STATE/hooks/redact.sh"); then
        printf '%s\n' "$kept" >>"$transcript"
      fi
      ;;
  esac
  printf '%s\n' "$line"
  # shellcheck disable=SC2016 # $p is jq's.
  case $line in
    "$marker"*) jq -cn --arg p "$transcript" '{transcript_path: $p}' | "$stop" ;;
  esac
done
