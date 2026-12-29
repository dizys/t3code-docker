#!/usr/bin/env bash
set -euo pipefail

stem="t3-${NATIVE_VERSION}-linux-${NATIVE_ARCH}"
archive="native-output/$stem.tar.gz"
(
  cd native-output
  sha256sum "$stem.tar.gz" | diff -u SHA256SUMS -
  mkdir runtime
  tar -xzf "$stem.tar.gz" --strip-components=1 -C runtime "$stem"
)

if [[ ${1:-} == --archive-only ]]; then
  # Image jobs consume this archive before the native API probes finish.
  revision=$(node --input-type=module -e 'import { PATCH_REVISION } from "./docker/runtime/distribution-spec.mjs"; console.log(PATCH_REVISION)')
  jq -e --arg version "$NATIVE_VERSION" --arg revision "$revision" \
    '.version == $version and .containerPatch.revision == $revision' native-output/runtime/package.json
  test -x native-output/runtime/t3
  exit 0
fi

node scripts/t3-projects-smoke.mjs native-output/runtime/t3 &
projects=$!
status=0
node scripts/t3-integration-smoke.mjs native-output/runtime/t3 "$archive" || status=1
wait "$projects" || status=1
exit "$status"
