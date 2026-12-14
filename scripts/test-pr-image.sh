#!/usr/bin/env bash
set -euo pipefail

variant=${1:?expected core or browser}
image="t3code:$variant"
pids=()
SMOKE_SUITE="pr" scripts/smoke-test.sh --variant "$variant" "$image" &
pids+=("$!")
# Keep the two service fixtures from booting their containers together.
(
  result=0
  scripts/test-services-e2e.sh "$image" || result=1
  if [[ "$variant" == core ]]; then
    scripts/test-services-tailscale-e2e.sh "$image" || result=1
  fi
  exit "$result"
) &
pids+=("$!")
if [[ "${LIFECYCLE:-false}" == true ]]; then
  scripts/test-toolchain-e2e.sh --variant "$variant" "$image" &
  pids+=("$!")
fi
status=0
for pid in "${pids[@]}"; do
  wait "$pid" || status=1
done
exit "$status"
