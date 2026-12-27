#!/usr/bin/env bash
# Disposable acceptance for the Docker sidecar (compose.docker.yaml). No live
# container, volume or port is used. Needs privileged containers and pulls
# public images inside the sidecar.
#
#   scripts/test-docker-e2e.sh IMAGE
#   T3_DOCKER_E2E_SYSBOX=1 scripts/test-docker-e2e.sh IMAGE   # under Sysbox
set -euo pipefail

IMAGE="${1:?Usage: scripts/test-docker-e2e.sh IMAGE}"
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT="t3-docker-e2e-$$"
SCRATCH="$(mktemp -d)"

# Not the deployment's container name or host ports.
cat > "$SCRATCH/test.yaml" <<'YAML'
services:
  t3code:
    container_name: !reset null
    ports: !reset []
YAML
FILES=(-f "$ROOT/compose.yaml" -f "$ROOT/compose.docker.yaml")
if [ "${T3_DOCKER_E2E_SYSBOX:-0}" = 1 ]; then FILES+=(-f "$ROOT/compose.docker.sysbox.yaml"); fi
FILES+=(-f "$SCRATCH/test.yaml")

# Not the owner of the image's account, and nothing from the caller's .env.
export T3_IMAGE="$IMAGE" T3_WORKSPACE_HOST="$SCRATCH/workspace" PUID=1201 PGID=1202 T3_PREINSTALL=none
compose() { docker compose --env-file /dev/null -p "$PROJECT" "${FILES[@]}" "$@"; }
agent() { compose exec -T -u t3 t3code bash -ceu "$1"; }

cleanup() {
  local result=$?
  if [ "$result" -ne 0 ]; then compose logs --tail 80 >&2 || true; fi
  compose down -v --timeout 45 >/dev/null 2>&1 || true
  # The workspace holds files owned by the test ids and by root.
  docker run --rm -v "$SCRATCH:/scratch" --entrypoint /bin/rm "$IMAGE" -rf /scratch/workspace >/dev/null 2>&1 || true
  rm -rf "$SCRATCH"
  return "$result"
}
trap cleanup EXIT

passed() { printf '  PASS %s\n' "$1"; }
# Retries, because a daemon or server that has just started is not yet ready.
eventually() {
  local attempt
  for attempt in $(seq 1 60); do
    if agent "$1" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  echo "  FAIL timed out after $attempt attempts: $1" >&2
  agent "$1"
}

compose up -d --no-build >/dev/null

eventually 'docker info'
passed 'the t3 user reaches the daemon through the default socket'
agent '[ "$(id -u):$(id -g)" = 1201:1202 ]
  [ "$(stat -c %g:%a /run/t3-docker/docker.sock)" = 1202:660 ]'
passed 'the socket belongs to a non-default PGID'
agent 'for port in 2375 2376; do
    if curl -s --max-time 3 "http://docker:$port/_ping"; then echo "daemon listens on $port" >&2; exit 1; fi
  done'
passed 'the daemon has no TCP API'

agent 'mkdir -p /workspace/demo /home/t3/demo
  cd /workspace/demo
  echo from-workspace > input
  echo from-home > /home/t3/demo/input
  printf "FROM alpine:3\nCOPY input /input\nRUN cat /input\n" > Dockerfile
  docker build -q -t e2e-build . >/dev/null
  [ "$(docker run --rm e2e-build cat /input)" = from-workspace ]'
passed 'build'
agent '[ "$(docker run --rm -v /workspace/demo:/data alpine:3 cat /data/input)" = from-workspace ]
  [ "$(docker run --rm -v /home/t3/demo:/data alpine:3 cat /data/input)" = from-home ]
  docker run --rm --user "$(id -u):$(id -g)" -v /workspace/demo:/data alpine:3 touch /data/output
  [ "$(stat -c %u:%g /workspace/demo/output)" = 1201:1202 ]'
passed 'workspace and home bind mounts, with matching ownership'

agent 'docker run -d --name e2e-web --restart unless-stopped -p 8080:80 nginx:alpine >/dev/null'
eventually 'curl -fsS --max-time 5 http://docker:8080'
passed 'published ports answer on docker:<port>'

agent 'docker run --rm alpine:3 nslookup docker.io >/dev/null
  cd /workspace/demo
  cat > compose.yaml <<YAML
services:
  web:
    image: nginx:alpine
  client:
    image: alpine:3
    depends_on: [web]
    command: sh -c "for i in 1 2 3 4 5 6 7 8 9 10; do wget -qO- http://web && exit 0; sleep 1; done; exit 1"
YAML
  docker compose run --rm client >/dev/null
  docker compose down >/dev/null'
passed 'DNS and Compose service names inside the daemon'

agent 't3-doctor | grep -A3 "Docker" | grep -q engine'
if agent 't3-doctor | grep -q "not reachable"'; then echo '  FAIL t3-doctor cannot reach the daemon' >&2; exit 1; fi
passed 't3-doctor reports the daemon'

# Each side restarts alone, cleanly or not, and keeps its images and containers.
for action in 'restart docker' 'restart t3code' 'kill docker' 'recreate docker'; do
  case "$action" in
    'kill docker') compose kill docker >/dev/null; compose start docker >/dev/null ;;
    'recreate docker') compose up -d --no-build --no-deps --force-recreate docker >/dev/null ;;
    *) compose $action >/dev/null ;;
  esac
  eventually 'docker image inspect e2e-build >/dev/null && curl -fsS --max-time 5 http://docker:8080'
  passed "recovers after: $action"
done

printf '\nDocker sidecar acceptance passed.\n'
