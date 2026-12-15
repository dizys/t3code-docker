#!/usr/bin/env bash
set -euo pipefail
archive="native-output/t3-${NATIVE_VERSION}-linux-${NATIVE_ARCH}.tar.gz"
(cd native-output && sha256sum -c SHA256SUMS)
if [[ -d native-output/contents ]]; then
  mv native-output/contents native-output/runtime
else
  mkdir native-output/runtime
  tar -xzf "$archive" --strip-components=1 -C native-output/runtime
fi
binary=native-output/runtime/t3
node scripts/t3-projects-smoke.mjs "$binary" &
probes=("$!")
node scripts/t3-integration-smoke.mjs "$binary" "$archive" &
probes+=("$!")
if [[ "${NATIVE_VERSION}" == *-nightly.* ]]; then
  node scripts/t3-integration-smoke.mjs "$binary" "$archive" --older-nightly &
  probes+=("$!")
fi
status=0
for pid in "${probes[@]}"; do wait "$pid" || status=1; done
exit "$status"
