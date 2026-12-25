#!/usr/bin/env bash
# `git "$@"` for a read of origin, once more after five seconds when it is refused. GitHub answered
# one fetch of a run with 403 while its sibling jobs got the same commit (2026-12-23). It is a
# download, and a second refusal is the step's own.
set -euo pipefail

if ! out="$(git "$@")"; then
  echo "git $1 was refused; once more in 5 s" >&2
  sleep 5
  out="$(git "$@")"
fi
[ -z "$out" ] || printf '%s\n' "$out"
