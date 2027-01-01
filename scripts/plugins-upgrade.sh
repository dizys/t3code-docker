#!/usr/bin/env bash
# Baseline downloads the pinned Tailscale package. Both later boots are offline.
set -euo pipefail
if [[ $# != 2 || -z ${1:-} || -z ${2:-} || $1 == -* || $2 == -* ]]; then
  echo "Usage: scripts/plugins-upgrade.sh BASELINE_IMAGE CANDIDATE_IMAGE" >&2
  exit 2
fi
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
volumes=()
container=
cleanup() {
  if [[ -n $container ]]; then docker rm -fv "$container" >/dev/null || true; fi
  if (( ${#volumes[@]} )); then docker volume rm "${volumes[@]}" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM
home=$(docker volume create)
volumes+=("$home")
system=$(docker volume create)
volumes+=("$system")

boot() {
  local phase=$1 image=$2 network=$3
  echo "Testing $phase with $image"
  container=$(docker run -d --network "$network" -e T3_PREINSTALL=none -e T3_SETUP_KEY=upgrade-test-only \
    -v "$home:/home/t3" -v "$system:/var/lib/t3code/services" "$image")
  docker exec -i -u 0 "$container" node --input-type=module - "$phase" < "$script_dir/plugins-upgrade.mjs"
  docker stop "$container" >/dev/null
  docker rm -v "$container" >/dev/null
  container=
}
boot baseline "$1" bridge
boot candidate "$2" none
boot rollback "$1" none
