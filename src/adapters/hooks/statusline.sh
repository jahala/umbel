#!/usr/bin/env bash
# claude runs this on every render of its status line, with a JSON snapshot on stdin that
# carries the subscription's rate-limit usage. Kept, it is state a caller can branch on.
# It prints nothing: nobody reads a worker's status line, and text there would move the
# pane that idle detection watches.
set -euo pipefail
# shellcheck source=lib.sh
. "${BASH_SOURCE[0]%/*}/lib.sh"
mkdir -p "$events"
# One fixed name: claude can end this script halfway when it draws again, and a name of
# its own each time would leave a file behind for each.
cat >"$events/quota.part"
mv -f "$events/quota.part" "$events/quota"
