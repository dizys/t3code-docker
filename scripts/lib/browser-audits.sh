#!/usr/bin/env bash

skills_editor_works() {
  [ "$HAS_BROWSER" -eq 1 ] || return 0
  docker cp scripts/skills-ui-audit.js "$NAME:/tmp/skills-ui-audit.js" >/dev/null 2>&1 || return 1
  docker cp scripts/skills-hooks-ui-audit.js "$NAME:/tmp/skills-hooks-ui-audit.js" >/dev/null 2>&1 || return 1
  docker cp scripts/skills-update-ui-audit.js "$NAME:/tmp/skills-update-ui-audit.js" >/dev/null 2>&1 || return 1
  docker exec "$NAME" mkdir -p /tmp/lib /tmp/fixtures || return 1
  docker cp scripts/lib/mcp-fixtures.cjs "$NAME:/tmp/lib/mcp-fixtures.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/files-fixtures.cjs "$NAME:/tmp/lib/files-fixtures.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/console-fixtures.cjs "$NAME:/tmp/lib/console-fixtures.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/chip-focus.cjs "$NAME:/tmp/lib/chip-focus.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/skills-fixtures.cjs "$NAME:/tmp/lib/skills-fixtures.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/skill-audit.cjs "$NAME:/tmp/lib/skill-audit.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/browser-audit-cases.cjs "$NAME:/tmp/lib/browser-audit-cases.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/fixtures/console "$NAME:/tmp/fixtures/" >/dev/null 2>&1 || return 1
  docker exec -e T3_UI_AUDIT_SCREENSHOTS=failures -e T3_UI_AUDIT_WORKERS=2 -e CHROME_PATH=/usr/bin/chromium \
    -e NODE_PATH=/opt/t3-mcp/node_modules \
    "$NAME" node /tmp/skills-ui-audit.js "http://127.0.0.1:3774/" "$SETUP_KEY" >>"$UI_AUDIT_LOG" 2>&1 || return 1
  docker exec -e T3_UI_AUDIT_SCREENSHOTS=failures -e T3_UI_AUDIT_WORKERS=2 -e CHROME_PATH=/usr/bin/chromium \
    -e NODE_PATH=/opt/t3-mcp/node_modules \
    "$NAME" node /tmp/skills-hooks-ui-audit.js "http://127.0.0.1:3774/" "$SETUP_KEY" >>"$UI_AUDIT_LOG" 2>&1 || return 1
  # The phone review's native keyboard-scroll check has failed with concurrent
  # scenarios on amd64. Retain its prior serial schedule and every assertion.
  docker exec -e T3_UI_AUDIT_SCREENSHOTS=failures -e T3_UI_AUDIT_WORKERS=1 -e CHROME_PATH=/usr/bin/chromium \
    -e NODE_PATH=/opt/t3-mcp/node_modules \
    "$NAME" node /tmp/skills-update-ui-audit.js "http://127.0.0.1:3774/" "$SETUP_KEY" >>"$UI_AUDIT_LOG" 2>&1
}

auto_update_settings_work() {
  [ "$HAS_BROWSER" -eq 1 ] || return 0
  docker cp scripts/auto-update-ui-audit.js "$NAME:/tmp/auto-update-ui-audit.js" >/dev/null 2>&1 || return 1
  docker exec "$NAME" mkdir -p /tmp/lib || return 1
  docker cp scripts/lib/browser-audit-cases.cjs "$NAME:/tmp/lib/browser-audit-cases.cjs" >/dev/null 2>&1 || return 1
  docker exec -e T3_UI_AUDIT_SCREENSHOTS=failures -e T3_UI_AUDIT_WORKERS=2 -e CHROME_PATH=/usr/bin/chromium \
    -e NODE_PATH=/opt/t3-mcp/node_modules \
    "$NAME" node /tmp/auto-update-ui-audit.js "http://127.0.0.1:3774/" "$SETUP_KEY" >>"$UI_AUDIT_LOG" 2>&1
}

mcp_editor_works() {
  [ "$HAS_BROWSER" -eq 1 ] || return 0
  docker exec "$NAME" mkdir -p /tmp/t3-mcp-audit/lib /tmp/t3-mcp-audit/fixtures || return 1
  docker cp scripts/lib/mcp-fixtures.cjs "$NAME:/tmp/t3-mcp-audit/lib/mcp-fixtures.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/browser-audit-cases.cjs "$NAME:/tmp/t3-mcp-audit/lib/browser-audit-cases.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/mcp-ui-audit.js "$NAME:/tmp/t3-mcp-audit/mcp-ui-audit.js" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/files-fixtures.cjs "$NAME:/tmp/t3-mcp-audit/lib/files-fixtures.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/console-fixtures.cjs "$NAME:/tmp/t3-mcp-audit/lib/console-fixtures.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/chip-focus.cjs "$NAME:/tmp/t3-mcp-audit/lib/chip-focus.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/skills-fixtures.cjs "$NAME:/tmp/t3-mcp-audit/lib/skills-fixtures.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/fixtures/console "$NAME:/tmp/t3-mcp-audit/fixtures/console" >/dev/null 2>&1 || return 1
  docker exec -e T3_UI_AUDIT_SCREENSHOTS=failures -e T3_UI_AUDIT_WORKERS=2 -e T3_SETUP_MODULE=/opt/t3-setup/mcp.mjs -e CHROME_PATH=/usr/bin/chromium -e NODE_PATH=/opt/t3/node_modules \
    "$NAME" node /tmp/t3-mcp-audit/mcp-ui-audit.js "http://127.0.0.1:3774/" "$SETUP_KEY" >>"$UI_AUDIT_LOG" 2>&1
}

gateways_page_works() {
  [ "$HAS_BROWSER" -eq 1 ] || return 0
  local audit=/tmp/t3-gateways-audit helper
  docker exec "$NAME" mkdir -p "$audit/lib" "$audit/fixtures" || return 1
  docker cp scripts/gateways-ui-audit.js "$NAME:$audit/gateways-ui-audit.js" >/dev/null 2>&1 || return 1
  for helper in gateways-fixtures console-fixtures skills-fixtures mcp-fixtures files-fixtures browser-audit-cases; do
    docker cp "scripts/lib/$helper.cjs" "$NAME:$audit/lib/$helper.cjs" >/dev/null 2>&1 || return 1
  done
  docker cp scripts/fixtures/console "$NAME:$audit/fixtures/console" >/dev/null 2>&1 || return 1
  docker exec -e T3_UI_AUDIT_SCREENSHOTS=failures -e T3_UI_AUDIT_WORKERS=2 -e T3_GATEWAYS_MODULE=/opt/t3-setup/gateways.mjs -e T3_SETUP_MODULE=/opt/t3-setup/mcp.mjs \
    -e CHROME_PATH=/usr/bin/chromium -e NODE_PATH=/opt/t3/node_modules -e T3_GATEWAYS_UI_OUTPUT="$audit/screens" \
    "$NAME" node "$audit/gateways-ui-audit.js" "http://127.0.0.1:3774/" "$SETUP_KEY" >>"$UI_AUDIT_LOG" 2>&1
}

credentials_browser_works() {
  [ "$HAS_BROWSER" -eq 1 ] || return 0
  local audit=/tmp/t3-credentials-audit
  docker exec "$NAME" mkdir -p "$audit/scripts/lib" "$audit/scripts/fixtures" "$audit/tests/fixtures" "$audit/docker" || return 1
  docker exec "$NAME" ln -sfn /opt/t3-setup "$audit/docker/setup" || return 1
  docker cp scripts/credentials-ui-audit.mjs "$NAME:$audit/scripts/credentials-ui-audit.mjs" >/dev/null 2>&1 || return 1
  docker cp scripts/lib/console-fixtures.cjs "$NAME:$audit/scripts/lib/console-fixtures.cjs" >/dev/null 2>&1 || return 1
  docker cp scripts/fixtures/console "$NAME:$audit/scripts/fixtures/console" >/dev/null 2>&1 || return 1
  for helper in credentials.mjs credential-keys.mjs; do
    docker cp "tests/fixtures/$helper" "$NAME:$audit/tests/fixtures/$helper" >/dev/null 2>&1 || return 1
  done
  docker exec -e CHROME_PATH=/usr/bin/chromium -e NODE_PATH=/opt/t3-mcp/node_modules -e T3_CREDENTIALS_UI_WIDTHS=390,640,1280 \
    "$NAME" node "$audit/scripts/credentials-ui-audit.mjs" >>"$UI_AUDIT_LOG" 2>&1
}

files_audit() {
  docker exec -e T3_UI_AUDIT_SCREENSHOTS=failures -e T3_UI_AUDIT_WORKERS=2 -e CHROME_PATH=/usr/bin/chromium -e NODE_PATH=/opt/t3-mcp/node_modules \
    "$NAME" node "/tmp/t3-files-audit/$1" "http://127.0.0.1:3774/" "$SETUP_KEY"
}
files_browser_works() {
  [ "$HAS_BROWSER" -eq 1 ] || return 0
  docker exec "$NAME" mkdir -p /tmp/t3-files-audit/lib /tmp/t3-files-audit/fixtures || return 1
  docker cp scripts/files-ui-audit.js "$NAME:/tmp/t3-files-audit/files-ui-audit.js" >/dev/null 2>&1 || return 1
  docker cp scripts/console-editor-ui-audit.js "$NAME:/tmp/t3-files-audit/console-editor-ui-audit.js" >/dev/null 2>&1 || return 1
  docker cp scripts/files-change-ui-audit.js "$NAME:/tmp/t3-files-audit/files-change-ui-audit.js" >/dev/null 2>&1 || return 1
  docker cp scripts/files-space-ui-audit.js "$NAME:/tmp/t3-files-audit/files-space-ui-audit.js" >/dev/null 2>&1 || return 1
  for helper in console-fixtures.cjs files-fixtures.cjs skills-fixtures.cjs mcp-fixtures.cjs console-download-fixture.cjs browser-audit-cases.cjs; do
    docker cp "scripts/lib/$helper" "$NAME:/tmp/t3-files-audit/lib/$helper" >/dev/null 2>&1 || return 1
  done
  docker cp scripts/fixtures/console "$NAME:/tmp/t3-files-audit/fixtures/console" >/dev/null 2>&1 || return 1
  # Each script runs two isolated scenarios at a time. Keep scripts sequential
  # so nesting worker pools never doubles the runner's browser concurrency.
  local result=0 script
  for script in files-ui-audit.js files-change-ui-audit.js files-space-ui-audit.js console-editor-ui-audit.js; do
    files_audit "$script" >>"$UI_AUDIT_LOG" 2>&1 || result=1
  done
  return "$result"
}

browser_audits() {
  local suite=$1
  if [[ "$suite" == all || "$suite" == skills ]]; then
    check "the Skills editor handles native policies, shared locations and file changes" skills_editor_works
  fi
  if [[ "$suite" == all || "$suite" == settings ]]; then
    check "update checks show progress and failures; automatic settings keep categories independent" auto_update_settings_work
    check "MCP controls refresh immediately and preserve editor revisions and values" mcp_editor_works
    check "gateways connect once, keep no key in the page and explain every failure" gateways_page_works
    check "Vault drafts, host trust, conflicts and recovery work on desktop, phone and Settings" credentials_browser_works
  fi
  if [[ "$suite" == all || "$suite" == files ]]; then
    check "Files browsing, selection, previews, Sizes and recovery work in every layout" files_browser_works
  fi
}
