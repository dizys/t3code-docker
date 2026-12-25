#!/usr/bin/env bash
# The supervisor between the entrypoint and T3 Code (docker/run-t3.sh).
#
#   bash tests/run-t3.test.sh
#
# A stand-in for T3 Code records each start and waits to be stopped. The
# supervisor has to start it again only when the setup page asked, pass a
# `docker stop` on, and end with T3 Code's own status otherwise.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_T3="$ROOT/docker/run-t3.sh"
# The entrypoint and helpers source the shared step-down from the image path;
# point them at the checkout instead.
export T3_STEP_DOWN_LIB="$ROOT/docker/lib"

pass=0
fail=0
ok() { printf '  PASS %s\n' "$1"; pass=$((pass + 1)); }
no() { printf '  FAIL %s\n' "$1"; fail=$((fail + 1)); }
is() {
  if [ "$2" = "$3" ]; then ok "$1"; else no "$1 (expected [$2], got [$3])"; fi
}

WORK="$(mktemp -d)"
trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$WORK"' EXIT
export T3_RUN_DIR="$WORK/run"

# The stand-in: logs "start <pid>" and "stop <pid>" to $WORK/log, and exits
# with $WORK/exit-code when that file appears (a crash), or 143 on SIGTERM.
FAKE="$WORK/fake-t3"
cat > "$FAKE" <<'EOF'
#!/usr/bin/env bash
log="$1"; work="$2"
echo "start $$" >> "$log"
trap 'echo "stop $$" >> "$log"; exit 143' TERM
while :; do
  if [ -f "$work/exit-code" ]; then code="$(cat "$work/exit-code")"; rm -f "$work/exit-code"; exit "$code"; fi
  sleep 0.1
done
EOF
chmod +x "$FAKE"

starts() { grep -c '^start' "$WORK/log" 2>/dev/null || echo 0; }
wait_for() { # seconds, condition
  local _
  for _ in $(seq 1 $(($1 * 10))); do eval "$2" && return 0; sleep 0.1; done
  return 1
}
current_pid() { cat "$T3_RUN_DIR/t3.pid" 2>/dev/null; }

: > "$WORK/log"
bash "$RUN_T3" "$FAKE" "$WORK/log" "$WORK" &
sup=$!
wait_for 5 '[ "$(starts)" = 1 ]' && ok "starts T3 Code and records its pid" || no "starts T3 Code and records its pid"
first="$(current_pid)"
is "the pid file names the running process" "$(sed -n 's/^start //p' "$WORK/log" | tail -1)" "$first"

# A restart asked for: the request, then SIGTERM to T3 Code.
touch "$T3_RUN_DIR/restart"
kill -TERM "$first"
wait_for 5 '[ "$(starts)" = 2 ]' && ok "a requested restart starts it again" || no "a requested restart starts it again"
second="$(current_pid)"
[ -n "$second" ] && [ "$second" != "$first" ] && ok "with a new pid recorded" || no "with a new pid recorded"
[ ! -e "$T3_RUN_DIR/restart" ] && ok "and the request is used up" || no "and the request is used up"
kill -0 "$sup" 2>/dev/null && ok "the supervisor kept running" || no "the supervisor kept running"

# docker stop: SIGTERM to the supervisor reaches T3 Code, and nothing restarts,
# even with a request lying around.
touch "$T3_RUN_DIR/restart"
kill -TERM "$sup"
status=0
wait "$sup" || status=$?
is "docker stop ends with T3 Code's own status" 143 "$status"
is "and T3 Code was stopped, not restarted" 2 "$(starts)"
grep -q "^stop $second" "$WORK/log" && ok "the stop reached T3 Code" || no "the stop reached T3 Code"
[ ! -e "$T3_RUN_DIR/t3.pid" ] && ok "the pid file is cleared" || no "the pid file is cleared"

# A crash: T3 Code exits on its own, with no request. The supervisor ends with
# that status, so the container's restart policy sees it.
: > "$WORK/log"
bash "$RUN_T3" "$FAKE" "$WORK/log" "$WORK" &
sup=$!
wait_for 5 '[ "$(starts)" = 1 ]' || true
echo 3 > "$WORK/exit-code"
status=0
wait "$sup" || status=$?
is "a crash ends the supervisor with T3 Code's status" 3 "$status"
is "and is not restarted" 1 "$(starts)"

# A request left from before a start is not one for it.
mkdir -p "$T3_RUN_DIR" && touch "$T3_RUN_DIR/restart"
: > "$WORK/log"
bash "$RUN_T3" "$FAKE" "$WORK/log" "$WORK" &
sup=$!
wait_for 5 '[ "$(starts)" = 1 ]' || true
echo 0 > "$WORK/exit-code"
status=0
wait "$sup" || status=$?
is "a stale request does not turn an exit into a restart" "1 0" "$(starts) $status"

# Without T3_RUN_DIR the pid and request live under T3CODE_HOME/run.
env -u T3_RUN_DIR T3CODE_HOME="$WORK/home/.t3" HOME="$WORK/home" \
  bash "$RUN_T3" "$FAKE" "$WORK/log" "$WORK" &
sup=$!
wait_for 5 '[ -f "$WORK/home/.t3/run/t3.pid" ]' \
  && ok "the default run dir is under T3CODE_HOME" \
  || no "the default run dir is under T3CODE_HOME"
kill -TERM "$sup" 2>/dev/null || true
wait "$sup" 2>/dev/null || true

# An explicit run dir outside /tmp is still honored (covered above), but /
# and /tmp are refused instead of being created or chmodded. Dot segments
# must not sneak past the check: /tmp/., /tmp/../tmp, /. and /tmp/.. are
# /tmp or / once normalized.
tmp_mode_before="$(stat -c %a /tmp)"
for bad in / /tmp /tmp/ //. /./ /tmp/. /tmp/.. /tmp/../tmp /tmp// //tmp /../ relative/path; do
  out="$(T3_RUN_DIR="$bad" bash "$RUN_T3" "$FAKE" "$WORK/log" "$WORK" 2>&1)" && status=0 || status=$?
  [ "$status" -ne 0 ] \
    && ok "T3_RUN_DIR=$bad is refused (exit $status)" \
    || no "T3_RUN_DIR=$bad is refused"
  case "$out" in
    *T3_RUN_DIR*) ok "T3_RUN_DIR=$bad says why" ;;
    *) no "T3_RUN_DIR=$bad says why" ;;
  esac
done
is "/tmp keeps its mode" "$tmp_mode_before" "$(stat -c %a /tmp)"

# The entrypoint runs the same check before anything else: a bypass value
# must fail there too, without creating or chmodding anything.
for bad in /tmp/. /tmp/../tmp /. /tmp/..; do
  out="$(T3_RUN_DIR="$bad" bash "$ROOT/docker/entrypoint.sh" "$FAKE" "$WORK/log" "$WORK" 2>&1)" && status=0 || status=$?
  [ "$status" -ne 0 ] \
    && ok "entrypoint refuses T3_RUN_DIR=$bad (exit $status)" \
    || no "entrypoint refuses T3_RUN_DIR=$bad"
  case "$out" in
    *T3_RUN_DIR*) ok "entrypoint T3_RUN_DIR=$bad says why" ;;
    *) no "entrypoint T3_RUN_DIR=$bad says why" ;;
  esac
done
is "/tmp still keeps its mode" "$tmp_mode_before" "$(stat -c %a /tmp)"

# A /tmp subdirectory override is still honored.
TMP_SUBDIR="$(mktemp -d /tmp/t3-run-t3-test-XXXXXX)"
T3_RUN_DIR="$TMP_SUBDIR" bash "$RUN_T3" "$FAKE" "$WORK/log" "$WORK" &
sup=$!
wait_for 5 '[ -f "$TMP_SUBDIR/t3.pid" ]' \
  && ok "a /tmp subdirectory override is still honored" \
  || no "a /tmp subdirectory override is still honored"
kill -TERM "$sup" 2>/dev/null || true
wait "$sup" 2>/dev/null || true
rm -rf "$TMP_SUBDIR"

# Project registration walks every checkout and shells out to node per repo, so
# it must not delay the server: the entrypoint backgrounds it and execs the
# supervisor immediately.
entrypoint_text="$(cat "$ROOT/docker/entrypoint.sh")"
case "$entrypoint_text" in
  *"( register_projects_when_ready || true ) &"*)
    ok "project registration is backgrounded" ;;
  *) no "project registration is backgrounded" ;;
esac
reg_fn="$(sed -n '/^register_projects() {/,/^}/p' "$ROOT/docker/entrypoint.sh")"
if [ -z "$reg_fn" ]; then
  no "register_projects is still defined in the entrypoint"
else
  ok "register_projects is still defined in the entrypoint"
  REG_WORK="$(mktemp -d)"
  mkdir -p "$REG_WORK/ws/repo/.git" "$REG_WORK/ws/empty" "$REG_WORK/ws/worktree"
  printf 'gitdir: /fixture/git\n' > "$REG_WORK/ws/worktree/.git"
  cat > "$REG_WORK/launcher" <<'EOF'
#!/usr/bin/env bash
sleep 2
printf '%s\n' "$*" >> "${REG_CALLS:?}"
EOF
  chmod +x "$REG_WORK/launcher"
  : > "$REG_WORK/calls"
  eval "$reg_fn"
  start="$SECONDS"
  REG_CALLS="$REG_WORK/calls" T3_AUTO_ADD_PROJECTS=1 T3_WORKSPACE="$REG_WORK/ws" \
    T3_INFRA_LAUNCHER="$REG_WORK/launcher" \
    bash -c 'log() { :; }; eval "$0"; ( register_projects || true ) & exec sleep 0.1' "$reg_fn"
  elapsed=$((SECONDS - start))
  [ "$elapsed" -lt 2 ] \
    && ok "a slow launcher does not block boot" \
    || no "a slow launcher does not block boot (took ${elapsed}s)"
  for _ in $(seq 1 75); do
    [ "$(wc -l < "$REG_WORK/calls")" -ge 2 ] && break
    sleep 0.1
  done
  grep -qF "project add $REG_WORK/ws/repo" "$REG_WORK/calls" \
    && ok "the backgrounded run still registers every checkout" \
    || no "the backgrounded run still registers every checkout"
  grep -qF "project add $REG_WORK/ws/worktree" "$REG_WORK/calls" \
    && ok "registration survives parent exec and handles Git worktrees" \
    || no "background worktree registration did not complete"
  if grep -q "empty" "$REG_WORK/calls"; then
    no "directories without a checkout stay unregistered"
  else
    ok "directories without a checkout stay unregistered"
  fi
  ready_fn="$(sed -n '/^register_projects_when_ready() {/,/^}/p' "$ROOT/docker/entrypoint.sh")"
  : > "$REG_WORK/ready"
  READY_AUDIT="$REG_WORK/ready" REG_CALLS="$REG_WORK/calls" T3_AUTO_ADD_PROJECTS=1 T3_WORKSPACE="$REG_WORK/ws" T3CODE_PORT=3773 \
    bash -c '
      eval "$1"
      probes=0
      curl() { probes=$((probes + 1)); [ "$probes" -ge 3 ]; }
      sleep() { :; }
      register_projects() { printf "%s\n" "$probes" > "$READY_AUDIT"; }
      register_projects_when_ready
    ' fixture "$ready_fn"
  [ "$(cat "$REG_WORK/ready")" = 3 ] \
    && ok "registration waits for server readiness before opening the database" \
    || no "registration did not wait for readiness"
  cat > "$REG_WORK/retry-launcher" <<'RETRY'
#!/bin/bash
printf '%s\n' "$*" >> "$REG_TRIES"
if [[ "$3" == */repo ]]; then
  echo "launcher warning" >&2
  echo "[12:34:56.789] ERROR (#1): ProjectAlreadyExistsError: An active project already exists for '$3'." >&2
  exit 1
fi
if [ ! -e "$REG_ONCE" ]; then
  : > "$REG_ONCE"
  echo "transient error for path containing ProjectAlreadyExistsError:" >&2
  exit 1
fi
RETRY
  chmod +x "$REG_WORK/retry-launcher"
  REG_TRIES="$REG_WORK/retries" REG_ONCE="$REG_WORK/once" T3_AUTO_ADD_PROJECTS=1 T3_WORKSPACE="$REG_WORK/ws" T3_INFRA_LAUNCHER="$REG_WORK/retry-launcher" \
    bash -c 'log() { :; }; eval "$1"; register_projects' fixture "$reg_fn"
  is "an active project is tried only once" 1 "$(grep -c '/repo$' "$REG_WORK/retries")"
  [ "$(grep -c '/worktree$' "$REG_WORK/retries")" = 2 ] \
    && ok "a transient project registration failure is retried without skipping other repos" \
    || no "project registration retries did not complete"
  rm -rf "$REG_WORK"
fi

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
