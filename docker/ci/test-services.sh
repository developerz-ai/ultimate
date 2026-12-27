#!/usr/bin/env bash
# CI only: the test services, or those named, up and healthy, their images through Google's public
# mirror of Docker Hub. Hub's outages and its limit for anonymous pulls do not reach that one.
#
#   docker/ci/test-services.sh [--pull] [service…]   # COMPOSE_FILE: other compose files, `:` between them
#
# `--pull` stops there and starts nothing: `scaffold-smoke` proves that a new app's own gate does that.
#
# The mirror is asked while the images are pulled and not after, and only when each is named by its
# digest: Docker checks what it gets against that, so a mirror can lack an image and never swap one.
# A pull that breaks off is tried twice more. It is a download, and nothing that was tested.
set -euo pipefail

up=true
if [ "${1:-}" = --pull ]; then
  up=false
  shift
fi
export COMPOSE_FILE="${COMPOSE_FILE:-docker/docker-compose.test.yml}"
daemon="${DOCKER_DAEMON_JSON:-/etc/docker/daemon.json}"

mirrors() { # the list as JSON; an empty one, because a reload leaves what the file no longer names
  local config='{}'
  [ ! -s "$daemon" ] || config="$(cat "$daemon")"
  jq --argjson list "$1" '."registry-mirrors" = $list' <<< "$config" | sudo tee "$daemon" > /dev/null
  sudo systemctl reload docker
}

images="$(docker compose config --images "$@")"
if by_tag="$(grep -vE '@sha256:[0-9a-f]{64}$' <<< "$images")"; then
  echo "not through the mirror, for want of a digest: ${by_tag//$'\n'/ }"
else
  before="$([ ! -s "$daemon" ] || jq -c '."registry-mirrors" // []' "$daemon")"
  mirrors '["https://mirror.gcr.io"]'
fi

for pause in 2 10 none; do
  if docker compose pull --quiet --include-deps "$@"; then break; fi
  if [ "$pause" = none ]; then
    echo '::error title=Test services::their images could not be pulled in three tries; why is in the lines above. fix: re-run this job, and if it stays red see https://www.dockerstatus.com'
    exit 1
  fi
  echo "the images did not all come; another try in ${pause} s"
  sleep "$pause"
done

[ -n "$by_tag" ] || mirrors "${before:-[]}"
[ "$up" = false ] || docker compose up -d --wait "$@"
