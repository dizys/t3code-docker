#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
root=/tmp/t3-console-audits

case "${1:-}" in
  archive)
    cd ..
    tar -cf - scripts/console-audits.sh scripts/lib/*.cjs scripts/fixtures/console \
      scripts/*-ui-audit.js scripts/ui-audit.js scripts/setup-bridge-audit.js \
      scripts/credentials-ui-audit.mjs tests/fixtures/{credentials,credential-keys}.mjs
    exit 0 ;;
  serve)
    mkdir -p "$root/docker"
    ln -s /opt/t3-setup "$root/docker/setup"
    if [[ $2 == vault ]]; then
      NODE_PATH=/opt/t3-mcp/node_modules exec bash ./console-audits.sh vault
    fi
    T3_PREINSTALL=none /usr/local/bin/entrypoint.sh env T3_SETUP_KEY=fixture /usr/local/bin/node /opt/t3-setup/server.mjs &
    server=$!
    trap 'kill "$server" 2>/dev/null || true' EXIT
    curl --retry 45 --retry-connrefused --retry-delay 1 -fsS -o /dev/null http://127.0.0.1:3774/hello
    export NODE_PATH=/opt/t3-mcp/node_modules T3_SETUP_MODULE=/opt/t3-setup/mcp.mjs T3_GATEWAYS_MODULE=/opt/t3-setup/gateways.mjs
    set -- "$2" fixture ;;
  stage)
    docker exec "$2" mkdir -p "$root/docker"
    docker exec "$2" ln -s /opt/t3-setup "$root/docker/setup"
    ./console-audits.sh archive | docker exec -i "$2" tar -xf - -C "$root"
    exit 0 ;;
  run)
    exec docker exec -e CHROME_PATH=/usr/bin/chromium -e NODE_PATH=/opt/t3-mcp/node_modules \
      -e T3_SETUP_MODULE=/opt/t3-setup/mcp.mjs -e T3_GATEWAYS_MODULE=/opt/t3-setup/gateways.mjs \
      "$2" bash "$root/scripts/console-audits.sh" "$3" "$4" ;;
esac

skills=(skills)
settings=(auto-update gateways)
editors=(mcp console-editor skills-update)
files=(files files-change files-space skills-hooks)
forms=(context layers row form-drafts)
case "${1:-}" in
  vault) audits=(credentials) ;;
  forms) audits=("${forms[@]}") ;;
  skills) audits=("${skills[@]}") ;;
  editors) audits=("${editors[@]}") ;;
  settings) audits=("${settings[@]}") ;;
  files) audits=("${files[@]}") ;;
  all) audits=("${skills[@]}" "${settings[@]}" "${editors[@]}" "${files[@]}" credentials "${forms[@]}") ;;
  *) exit 2 ;;
esac

export T3_UI_AUDIT_SCREENSHOTS=failures T3_CREDENTIALS_UI_WIDTHS=390,640,1280
status=0
vault_pid=
for audit in "${audits[@]}"; do
  if [[ $audit == credentials ]]; then
    node credentials-ui-audit.mjs &
    vault_pid=$!
    continue
  fi
  # Native keyboard scrolling needs an idle browser during Skills update review.
  workers=3
  if [[ "$audit" == skills-update ]]; then workers=1; fi
  T3_UI_AUDIT_WORKERS=$workers node "$audit-ui-audit.js" http://127.0.0.1:3774/ "${2:?missing key}" || status=1
done
if [[ -n $vault_pid ]]; then wait "$vault_pid" || status=1; fi
exit "$status"
