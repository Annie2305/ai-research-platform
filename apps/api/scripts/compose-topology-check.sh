#!/usr/bin/env bash
# AC-12 on the running Compose stack (spec § Acceptance criteria; ticket 29). `compose-topology.test.ts` checks the same
# properties on `docker compose config`; this checks what actually runs, on every container of every service:
#   - every service is up: health checks healthy, workers logged their start, one-shots exited 0;
#   - each container is on exactly the networks of security-boundaries §3, and app, sim and sandbox-control are internal;
#   - only sandbox-manager mounts the container runtime socket (RA-01 C1, C2);
#   - only api and web publish ports, all bound to 127.0.0.1;
#   - reachability, by TCP connections to each target container's own addresses (and its service name), so any answer
#     at all, a 403 included, counts as reachable: only the job-worker reaches the Mock Simulator and the Sandbox
#     Manager; the manager, the simulator and the web app reach no data service;
#   - the API image refuses AUTH_MODE=dev outside local/ci, the agent-worker image refuses to start without
#     AGENT_PROVIDER_ATTRIBUTION, and the manager image refuses a database credential;
#   - smoke: the web app and its /api proxy, the API's content origin, and the seeded domain bundles.
#
#   apps/api/scripts/compose-topology-check.sh                                  # its own project, removed afterwards
#   ARP_TOPOLOGY_PROJECT=<project> apps/api/scripts/compose-topology-check.sh    # a running project, left running
#
# From the repository root; needs Docker (Compose v2) and curl. Synthetic data only.
set -euo pipefail
cd "$(dirname "$0")/../../.."
if [ -n "${ARP_TOPOLOGY_PROJECT:-}" ]; then
  P="$ARP_TOPOLOGY_PROJECT" OWN=0
else
  P="arp-topology-$$" OWN=1
  export ARP_API_PORT="${ARP_API_PORT:-18290}" ARP_CONTENT_PORT="${ARP_CONTENT_PORT:-18291}" ARP_WEB_PORT="${ARP_WEB_PORT:-18292}"
fi
dc() { docker compose -p "$P" "$@"; }
BEFORE=""    # every image ID on the engine before this run's build (own project only)
BUILD_LOG="" # the build's output: the classic builder prints each step's image as " ---> <id>"
cleanup() {
  [ "$OWN" = 1 ] || return 0
  dc down -v --remove-orphans >/dev/null 2>&1 || true
  # The images it built: its project's tags, then every step image its own build printed (the classic builder keeps
  # each step, in every stage of a multi-stage Dockerfile, as an untagged image) that didn't exist before the run.
  # Cached steps and base images were on the engine already, and nothing another build made is in this log, so only
  # what this run created goes; the fixed sandbox image tag stays. (BuildKit leaves no step images: the tags suffice.)
  local tags steps id left
  tags="$(docker images --format '{{.Repository}}:{{.Tag}}' | grep "^$P-" || true)"
  for t in $tags; do docker rmi "$t" >/dev/null 2>&1 || true; done
  steps=""
  if [ -n "$BUILD_LOG" ] && [ -f "$BUILD_LOG" ]; then
    for id in $(grep -oE '^ ---> [0-9a-f]{12}$' "$BUILD_LOG" | awk '{print $2}' | sort -u); do
      id="$(docker inspect -f '{{.Id}}' "$id" 2>/dev/null)" || continue
      echo "$BEFORE" | grep -qxF "$id" || steps="$steps $id"
    done
    rm -f "$BUILD_LOG"
  fi
  # Children first: repeat until a pass removes nothing.
  for _ in $(seq 1 50); do
    left=""
    for id in $steps; do docker image inspect "$id" >/dev/null 2>&1 && { docker rmi "$id" >/dev/null 2>&1 || left="$left $id"; }; done
    [ -z "$left" ] && break
    [ "$left" = "$steps" ] && break
    steps="$left"
  done
}
trap cleanup EXIT
FAILS=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*" >&2; FAILS=$((FAILS + 1)); }
check() { local what=$1; shift; if "$@" >/dev/null 2>&1; then ok "$what"; else bad "$what"; fi; }
refuse() { local what=$1; shift; if "$@" >/dev/null 2>&1; then bad "$what (succeeded)"; else ok "$what"; fi; }
# Every container of a service (all of them, not just the first: a scaled service is checked replica by replica).
cids() { dc ps -aq "$1"; }
# The IPv4 addresses of every container of a service, on all its networks.
ips() { for id in $(cids "$1"); do docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{"\n"}}{{end}}' "$id"; done | grep -v '^$' | sort -u; }

if [ "$OWN" = 1 ]; then
  echo "-- starting project $P (web :$ARP_WEB_PORT, api :$ARP_API_PORT, content :$ARP_CONTENT_PORT)"
  BEFORE="$(docker images -aq --no-trunc | sort -u)"
  BUILD_LOG="$(mktemp)"
  dc build > "$BUILD_LOG" 2>&1 || { tail -40 "$BUILD_LOG" >&2; exit 1; }
  dc up -d >/dev/null
fi

echo "-- services"
HEALTHY="postgres redis s3 api sandbox-manager mock-simulator web"
for _ in $(seq 1 180); do
  all=1
  for s in $HEALTHY; do
    [ -n "$(cids "$s")" ] || all=0
    for id in $(cids "$s"); do [ "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id" 2>/dev/null)" = healthy ] || all=0; done
  done
  [ "$all" = 1 ] && break
  sleep 2
done
for s in $HEALTHY; do
  [ -n "$(cids "$s")" ] || bad "$s has no container"
  for id in $(cids "$s"); do check "$s ${id:0:12} is healthy" test "$(docker inspect -f '{{.State.Health.Status}}' "$id")" = healthy; done
done
for s in migrate s3-init sandbox-image; do
  for id in $(cids "$s"); do check "one-shot $s ${id:0:12} exited 0" test "$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$id")" = "exited 0"; done
done
for s in agent-worker job-worker; do
  for id in $(cids "$s"); do
    check "$s ${id:0:12} is running and logged its start" sh -c "[ \"\$(docker inspect -f '{{.State.Running}}' $id)\" = true ] && docker logs $id 2>&1 | grep -q '$s started'"
  done
done
# The job-worker read the Mock Simulator's capabilities over sim before seeding (ticket 34).
JW="$(cids job-worker | head -1)"
for _ in $(seq 1 60); do docker logs "$JW" 2>&1 | grep -q 'domain bundles seeded' && break; sleep 2; done
check "job-worker seeded the domain bundles after reading the simulator's capabilities" sh -c "docker logs $JW 2>&1 | grep -q 'domain bundles seeded'"

echo "-- networks (security-boundaries §3)"
expected_networks() {
  case $1 in
    web) echo "edge" ;;
    api) echo "app edge" ;;
    agent-worker | postgres | redis | s3 | s3-init | migrate) echo "app" ;;
    job-worker) echo "app sandbox-control sim" ;;
    sandbox-manager) echo "sandbox-control" ;;
    mock-simulator) echo "sim" ;;
    sandbox-image) echo "none" ;;
    *) echo "?" ;;
  esac
}
SERVICES="$(dc config --services | sort)"
for s in $SERVICES; do
  [ -n "$(cids "$s")" ] || { bad "$s has no container"; continue; }
  for id in $(cids "$s"); do
    actual="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$id" | sed "s/^${P}_//" | grep -v '^$' | sort | xargs)"
    [ "$s" = sandbox-image ] && actual="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$id")"
    check "$s ${id:0:12} is on: $(expected_networks "$s")" test "$actual" = "$(expected_networks "$s")"
  done
done
for n in app sim sandbox-control; do check "network $n is internal" test "$(docker network inspect -f '{{.Internal}}' "${P}_$n")" = true; done
check "network edge is not internal" test "$(docker network inspect -f '{{.Internal}}' "${P}_edge")" = false

echo "-- runtime socket and published ports"
holders=""
publishers=""
for s in $SERVICES; do
  for id in $(cids "$s"); do
    docker inspect -f '{{range .Mounts}}{{.Source}} {{.Destination}}{{"\n"}}{{end}}' "$id" | grep -Eq '(docker|containerd|podman|crio)\.sock' && holders="$holders $s"
    bindings="$(docker inspect -f '{{range $p, $b := .NetworkSettings.Ports}}{{range $b}}{{.HostIp}}{{"\n"}}{{end}}{{end}}' "$id" | grep -v '^$' || true)"
    if [ -n "$bindings" ]; then
      publishers="$publishers $s"
      check "$s ${id:0:12} binds its ports to 127.0.0.1 only" test -z "$(echo "$bindings" | grep -v '^127\.0\.0\.1$')"
    fi
  done
done
check "only sandbox-manager mounts a runtime socket (got:$holders)" test "$holders" = " sandbox-manager"
check "only api and web publish ports (got:$publishers)" test "$publishers" = " api web"

echo "-- reachability (TCP connections)"
# tcp_in <container> <host> <port>: exits 0 only if a TCP connection opens within 3 s (a node or python client).
tcp_in() {
  if docker exec "$1" sh -c 'command -v node' >/dev/null 2>&1; then
    docker exec "$1" node -e "const s=require('net').connect(+process.argv[2],process.argv[1]);s.setTimeout(3000,()=>process.exit(1));s.on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))" "$2" "$3"
  else
    docker exec "$1" python -c "import socket,sys; socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=3)" "$2" "$3"
  fi
}
# reaches <source service> <target service> <port>: from every source container, to the target's name and every one of
# its addresses. unreachable: no source container connects to the target at all.
reaches() { for src in $(cids "$1"); do for host in "$2" $(ips "$2"); do tcp_in "$src" "$host" "$3" || return 1; done; done; }
unreachable() { for src in $(cids "$1"); do for host in "$2" $(ips "$2"); do tcp_in "$src" "$host" "$3" && return 1; done; done; return 0; }
# Positive controls: the probe client works in every source, so a refusal below is the network's, not a broken probe.
check "probe works in web" tcp_in "$(cids web | head -1)" 127.0.0.1 3000
check "probe works in sandbox-manager" tcp_in "$(cids sandbox-manager | head -1)" 127.0.0.1 8080
check "probe works in mock-simulator" tcp_in "$(cids mock-simulator | head -1)" 127.0.0.1 8080
check "probe works in api" tcp_in "$(cids api | head -1)" 127.0.0.1 8080
check "probe works in agent-worker" tcp_in "$(cids agent-worker | head -1)" api 8080
check "job-worker reaches the Mock Simulator" reaches job-worker mock-simulator 8080
check "job-worker reaches the Sandbox Manager" reaches job-worker sandbox-manager 8080
check "web reaches the API (its /api proxy)" tcp_in "$(cids web | head -1)" api 8080
for s in api agent-worker web; do
  check "$s can't reach the Mock Simulator" unreachable "$s" mock-simulator 8080
  check "$s can't reach the Sandbox Manager" unreachable "$s" sandbox-manager 8080
done
for target in postgres:5432 redis:6379 s3:8333; do
  for s in web sandbox-manager mock-simulator; do check "$s can't reach $target" unreachable "$s" "${target%%:*}" "${target##*:}"; done
done
for s in sandbox-manager mock-simulator; do check "$s can't reach api:8080" unreachable "$s" api 8080; done
check "sandbox-manager can't reach mock-simulator:8080" unreachable sandbox-manager mock-simulator 8080
check "mock-simulator can't reach sandbox-manager:8080" unreachable mock-simulator sandbox-manager 8080
refuse "sandbox-manager can't reach the internet (1.1.1.1:443)" tcp_in "$(cids sandbox-manager | head -1)" 1.1.1.1 443

echo "-- start-up refusals (images as Compose runs them)"
out="$(dc run --rm --no-deps -e DEPLOYMENT_ENV=production api 2>&1)" && code=0 || code=$?
check "api refuses AUTH_MODE=dev with DEPLOYMENT_ENV=production (exit 78)" sh -c "[ $code = 78 ] && echo \"\$1\" | grep -q 'Refusing to start: AUTH_MODE=dev'" _ "$out"
out="$(dc run --rm --no-deps -e AGENT_PROVIDER_ATTRIBUTION= agent-worker 2>&1)" && code=0 || code=$?
check "agent-worker refuses to start without AGENT_PROVIDER_ATTRIBUTION (exit 78)" sh -c "[ $code = 78 ] && echo \"\$1\" | grep -q 'AGENT_PROVIDER_ATTRIBUTION is required'" _ "$out"
out="$(dc run --rm --no-deps -e DATABASE_URL=postgres://x sandbox-manager 2>&1)" && code=0 || code=$?
check "sandbox-manager refuses a database credential (exit 2, RA-01 C3)" sh -c "[ $code = 2 ] && echo \"\$1\" | grep -q DATABASE_URL" _ "$out"

echo "-- smoke"
WEB="http://127.0.0.1:$(dc port web 3000 | sed 's/.*://')"
CONTENT="http://127.0.0.1:$(dc port api 8081 | sed 's/.*://')"
check "web /healthz" curl -fsS "$WEB/healthz"
check "web serves the app" curl -fsS -o /dev/null "$WEB/"
check "web /api proxy lists the seeded workbenches" sh -c "curl -fsS '$WEB/api/v1/workbenches' | grep -q 'CoWoS-AP6'"
check "content origin /healthz" curl -fsS "$CONTENT/healthz"

if [ "$FAILS" -gt 0 ]; then echo "FAIL: $FAILS check(s) failed" >&2; exit 1; fi
echo "PASS: AC-12 topology on project $P"
