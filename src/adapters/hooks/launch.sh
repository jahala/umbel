#!/usr/bin/env bash
# usage: launch.sh ENV_BUFFER BIN [ARG...]
# The worker's pane runs this. It hands the worker its environment, starts it, and records
# how it ended.
#
# Named launch.sh, not exec.sh: every spawn rewrites its wrapper, and an older umbel that is
# still running (a long-lived MCP server) owns exec.sh.

# The environment never rides a command line (umbel#93). It is read from the tmux buffer
# through a pipe and the buffer deleted. Every variable the pane inherited is dropped but
# the ones tmux sets to describe the pane, and the worker's own exports are applied. All of
# it with builtins, so no process started here carries a value on its command line.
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

# The worker runs in the background so that the traps fire while this waits, and <&0 keeps
# the pane's tty as its stdin. HUP and TERM are passed on and remembered, so a worker that
# exits cleanly after one still reads as ended by it. USR1 and USR2 are passed on only. INT
# and QUIT come from the tty to the whole process group, so this only has to survive them:
# a no-op trap, which unlike an ignored signal the worker does not inherit.
#
# The names set before the worker starts are umbel's own: one it was given keeps its export.
umbel_child=''
umbel_trapped=''
# shellcheck disable=SC2329 # The traps call it.
forward() {
  if [ -n "$umbel_child" ]; then kill -s "$1" "$umbel_child" 2>/dev/null || true; fi
}
trap 'umbel_trapped=HUP; forward HUP' HUP
trap 'umbel_trapped=TERM; forward TERM' TERM
trap 'forward USR1' USR1
trap 'forward USR2' USR2
trap ':' INT QUIT
"$@" <&0 &
umbel_child=$!
# A trapped signal interrupts wait before the worker is gone. Wait again until it is, then
# once more for the status bash kept for it.
while wait "$umbel_child"; [ $? -gt 128 ] && kill -0 "$umbel_child" 2>/dev/null; do :; done
wait "$umbel_child" 2>/dev/null
status=$?
signal=''
if [ "$status" -gt 128 ] && name=$(kill -l "$((status - 128))" 2>/dev/null); then
  signal="SIG${name#SIG}"
elif [ -n "$umbel_trapped" ]; then
  signal="SIG$umbel_trapped"
fi

# Written to events/exit, and then ended the same way, so tmux's own pane status agrees.
# tmux builds differ in whether they record a dead pane's status at all (Ubuntu's 3.4 did
# not, umbel#91). The directory is never made here: a purged session must stay purged.
events="${UMBEL_STATE:?}/sessions/${UMBEL_SESSION_ID:?}/events"
if [ -d "$events" ]; then
  if [ -n "$signal" ]; then
    printf '{"signal":"%s"}' "$signal" >"$events/.exit.tmp.$$"
  else
    printf '{"exitCode":%d}' "$status" >"$events/.exit.tmp.$$"
  fi
  mv -f "$events/.exit.tmp.$$" "$events/exit" 2>/dev/null
fi
if [ -n "$signal" ]; then
  trap - "${signal#SIG}"
  kill -s "${signal#SIG}" $$
fi
exit "$status"
