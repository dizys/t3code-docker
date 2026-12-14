#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

files=(files files-change files-space console-editor)
skills=(skills skills-hooks skills-update)
settings=(auto-update mcp gateways)
all=("${skills[@]}" "${settings[@]}" "${files[@]}")

case "${1:-}" in
  archive)
    tar -cf - console-audits.sh lib/*.cjs fixtures/console "${all[@]/%/-ui-audit.js}"
    exit 0 ;;
  all)
    audits=("${all[@]}")
    url=http://127.0.0.1:3774/
    key=${2:?missing setup key}
    export T3_UI_AUDIT_PROFILE=all ;;
  files|skills|settings)
    case "$1" in
      files) audits=("${files[@]}") ;;
      skills) audits=("${skills[@]}") ;;
      settings) audits=("${settings[@]}") ;;
    esac
    port=${T3_PREVIEW_PORT:-23785}
    url="http://127.0.0.1:$port/"
    key=dev
    node console-preview.mjs --port "$port" &
    pid=$!
    trap 'kill "$pid" 2>/dev/null || true' EXIT
    curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$url" >/dev/null
    kill -0 "$pid"
    export T3_UI_AUDIT_PROFILE=pr ;;
  *) echo "Usage: $0 files|skills|settings|archive|all KEY" >&2; exit 2 ;;
esac

export T3_UI_AUDIT_SCREENSHOTS=failures
status=0
for audit in "${audits[@]}"; do
  # Native keyboard scrolling needs an idle browser during Skills update review.
  workers=2
  if [[ "$audit" == skills-update ]]; then workers=1; fi
  T3_UI_AUDIT_WORKERS=$workers node "$audit-ui-audit.js" "$url" "$key" || status=1
done
exit "$status"
