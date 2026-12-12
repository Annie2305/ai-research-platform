#!/usr/bin/env bash
# AC-16 (b), (c), (d) Compose-level process tests (spec § Test strategy: "SIGKILL of the job-worker, agent-worker and
# sandbox-manager"; ticket 28). On the Compose stack, with the development model analysing an attached CSV through
# run_python in the real CPU sandbox:
#   (b) SIGKILL the agent-worker mid-run_python: the run fails worker_lost, its Python job is cancelled, the transcript is
#       repaired, the sandbox is removed, and the next message succeeds on a new agent-worker.
#   (c) SIGKILL the job-worker during execution: the job fails worker_lost, the tool returns it, the sandbox is removed,
#       and the next analysis succeeds on a new job-worker.
#   (d) SIGKILL the sandbox-manager during execution and start it again: sandbox_lost, the sandbox is reaped, and the
#       next analysis succeeds.
#
#   apps/api/scripts/compose-python-sigkill.sh        # from the repository root; needs Docker (Colima) and curl
#
# Runs in its own Compose project (and host ports), with synthetic data, and removes it afterwards (containers, volumes,
# the images it built, and any sandbox it left). The sandbox gets a small CPU quota so the analysis runs long enough
# to be interrupted, and limits that fit a 2 CPU / 4 GiB VM.
set -euo pipefail
cd "$(dirname "$0")/../../.."
P="arp-pysigkill-$$"
export ARP_API_PORT="${ARP_API_PORT:-18190}" ARP_CONTENT_PORT="${ARP_CONTENT_PORT:-18191}" ARP_WEB_PORT="${ARP_WEB_PORT:-18192}"
# 0.05 CPU: importing pandas and matplotlib alone takes tens of seconds, so each analysis is still running when it is
# interrupted (with a faster sandbox it could finish, legitimately, before a killed agent-worker's lease expires).
export SANDBOX_CPUS="${SANDBOX_CPUS:-0.05}" PYTHON_DEFAULT_JOB_TIMEOUT_S=300 SANDBOX_MEMORY_BYTES=805306368 SANDBOX_SCRATCH_BYTES=134217728 SANDBOX_OUTPUT_QUOTA_BYTES=67108864 SANDBOX_OUTPUT_MAX_FILE_BYTES=16777216
export PYTHON_JOB_LEASE_SECONDS=3 PYTHON_POLL_INTERVAL_MS=200
API="http://127.0.0.1:${ARP_API_PORT}/api/v1"
H='x-dev-user: researcher'
WB=01900000-0000-7000-8000-000000000101 # CoWoS-AP6 from the dev seed (the researcher owns it; it has a development config)
WORK="$(mktemp -d)"
dc() { docker compose -p "$P" "$@"; }
sql() { dc exec -T postgres psql -U arp -d arp -tAc "$1"; }
cleanup() {
  docker rm -f "$P-agent-a" "$P-agent-b" "$P-jobs-a" "$P-jobs-b" >/dev/null 2>&1 || true
  dc down -v --remove-orphans >/dev/null 2>&1 || true
  for c in $(docker ps -aq --filter "label=arp.sandbox.scope=$P"); do docker rm -f -v "$c" >/dev/null 2>&1 || true; done
  for v in $(docker volume ls -q --filter "label=arp.sandbox.scope=$P"); do docker volume rm -f "$v" >/dev/null 2>&1 || true; done
  # The images it built, by tag (they share one ID, so removing by ID would refuse); shared layers stay cached.
  for i in $(docker images --format '{{.Repository}}:{{.Tag}}' | grep "^$P-"); do docker rmi "$i" >/dev/null 2>&1 || true; done
  rm -rf "$WORK"
}
trap cleanup EXIT
fail() {
  echo "FAIL: $*" >&2
  if [ -n "${EX:-}" ]; then
    echo "-- execution $EX:" >&2
    sql "SELECT j.status, j.failure_code, j.cancel_requested_at IS NOT NULL, j.cancel_status, x.failure_code, x.worker_lost_at IS NOT NULL FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE x.id = '$EX'" >&2 || true
    for c in "$P-agent-a" "$P-agent-b" "$P-jobs-a" "$P-jobs-b"; do echo "-- $c (tail)" >&2; docker logs --tail 15 "$c" 2>&1 | cut -c1-300 >&2 || true; done
  fi
  exit 1
}
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[process.argv[1]]))' "$1"; }
# wait_for <seconds> <description> <command...>: polls once a second until the command succeeds.
wait_for() {
  local secs=$1 what=$2; shift 2
  for _ in $(seq 1 "$secs"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  fail "timed out waiting for: $what"
}
is() { [ "$(sql "$1")" = "$2" ]; }
agent() { dc run -d --name "$P-agent-$1" -e RUN_LEASE_SECONDS=3 agent-worker >/dev/null 2>&1; wait_for 60 "agent-worker $1" sh -c "docker logs $P-agent-$1 2>&1 | grep -q 'agent-worker started'"; }
jobs() { dc run -d --name "$P-jobs-$1" job-worker >/dev/null 2>&1; wait_for 60 "job-worker $1" sh -c "docker logs $P-jobs-$1 2>&1 | grep -q 'job-worker started'"; }
send() { # send <text> [csv]: returns the run ID
  local body
  if [ "${2:-}" = csv ]; then body="{\"text\":\"$1\",\"file_refs\":[{\"version_id\":\"$CSV\"}]}"; else body="{\"text\":\"$1\"}"; fi
  curl -fsS -H "$H" -H 'content-type: application/json' -d "$body" "$API/sessions/$SESSION/messages" | json id
}
running_execution() { # the run's Python execution, once its sandbox runs
  local ex
  for _ in $(seq 1 120); do
    ex=$(sql "SELECT x.id FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.agent_run_id = '$1' AND j.status = 'running'")
    if [ -n "$ex" ] && [ -n "$(docker ps -q --filter "label=arp.sandbox.execution=$ex" --filter "label=arp.sandbox.role=sandbox")" ]; then echo "$ex"; return; fi
    sleep 1
  done
  fail "run $1's sandbox never ran"
}
sandbox_gone() { [ -z "$(docker ps -aq --filter "label=arp.sandbox.execution=$1")" ] && [ -z "$(docker volume ls -q --filter "label=arp.sandbox.execution=$1")" ]; }
analysis_succeeds() { # the session continues: a new analysis succeeds
  local run; run=$(send "$1" csv)
  wait_for 240 "run $run to succeed" is "SELECT status FROM agent_runs WHERE id = '$run'" succeeded
  is "SELECT status FROM tool_executions WHERE agent_run_id = '$run' AND tool_id = 'run_python'" succeeded || fail "the next analysis didn't succeed"
}

echo "== starting postgres, redis, s3, api and sandbox-manager ($P)"
dc up -d --build --wait postgres redis s3 api sandbox-manager >/dev/null 2>&1 || fail "the stack didn't start"

echo "== enabling read_file and run_python on CoWoS-AP6, uploading a CSV, opening a chat"
curl -fsS -H "$H" "$API/workbenches/$WB/agent-config" > "$WORK/config.json"
curl -fsS -H "$H" "$API/catalog/tools" > "$WORK/tools.json"
node -e '
  const fs = require("fs"); const c = JSON.parse(fs.readFileSync(process.argv[1])); const tools = JSON.parse(fs.readFileSync(process.argv[2]));
  const pick = (id) => { const t = tools.find((x) => x.tool_id === id); return { tool_id: t.tool_id, version: t.version }; };
  fs.writeFileSync(process.argv[3], String(c.version));
  fs.writeFileSync(process.argv[4], JSON.stringify({ model: { catalog_entry_id: c.snapshot.model.catalog_entry_id }, parameters: c.snapshot.parameters ?? {}, tools: ["mock_lookup", "read_file", "run_python"].map(pick), skills: [] }));
' "$WORK/config.json" "$WORK/tools.json" "$WORK/version" "$WORK/put.json"
curl -fsS -X PUT -H "$H" -H 'content-type: application/json' -H "if-match: \"$(cat "$WORK/version")\"" --data-binary @"$WORK/put.json" "$API/workbenches/$WB/agent-config" >/dev/null
{ echo "step,temperature,pressure"; for i in $(seq 1 200); do echo "$i,$((20 + i % 7)).5,1.0$((i % 3))"; done; } > "$WORK/data.csv"
CSV=$(curl -fsS -H "$H" -F "path=/sigkill-python-$$/data.csv" -F "file=@$WORK/data.csv" "$API/workbenches/$WB/files" | json id)
SESSION=$(curl -fsS -H "$H" -H 'content-type: application/json' -d "{\"workbench_id\":\"$WB\"}" "$API/sessions" | json id)
agent a
jobs a

echo "== (b) SIGKILL the agent-worker mid-run_python"
RUN=$(send "Analyse this" csv)
EX=$(running_execution "$RUN")
docker kill -s KILL "$P-agent-a" >/dev/null
agent b
wait_for 60 "run $RUN to fail" is "SELECT status || '/' || failure_code FROM agent_runs WHERE id = '$RUN'" failed/worker_lost
wait_for 60 "its Python job to be cancelled" is "SELECT j.status || '/' || x.failure_code FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE x.id = '$EX'" cancelled/cancelled
is "SELECT string_agg(entry_kind, ',' ORDER BY seq) FROM session_transcript_entries WHERE run_id = '$RUN'" "user,assistant,tool_result,assistant,tool_result,platform_interruption" || fail "transcript not repaired"
is "SELECT count(*) FROM file_versions WHERE created_by_kind = 'sandbox_execution' AND created_by_ref = '$EX'" 1 || fail "outputs committed for a cancelled job"
wait_for 60 "sandbox $EX to be removed" sandbox_gone "$EX"
NEXT=$(send "look something up")
wait_for 60 "the next message to succeed" is "SELECT status FROM agent_runs WHERE id = '$NEXT'" succeeded
echo "   run worker_lost, job cancelled (log only), transcript repaired, sandbox removed, next message succeeded"

echo "== (c) SIGKILL the job-worker during execution"
RUN=$(send "Analyse again" csv)
EX=$(running_execution "$RUN")
docker kill -s KILL "$P-jobs-a" >/dev/null
jobs b
wait_for 90 "job $EX to fail worker_lost" is "SELECT j.status || '/' || j.failure_code FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE x.id = '$EX'" failed/worker_lost
wait_for 60 "run $RUN to finish" is "SELECT status FROM agent_runs WHERE id = '$RUN'" succeeded
is "SELECT error_code FROM tool_executions WHERE agent_run_id = '$RUN' AND tool_id = 'run_python'" worker_lost || fail "the tool didn't return worker_lost"
wait_for 90 "sandbox $EX to be removed" sandbox_gone "$EX"
analysis_succeeds "Analyse once more"
echo "   job worker_lost, tool returned worker_lost, sandbox removed, next analysis succeeded on the new job-worker"

echo "== (d) SIGKILL the sandbox-manager during execution, then start it again"
RUN=$(send "Analyse a third time" csv)
EX=$(running_execution "$RUN")
docker kill -s KILL "$(dc ps -q sandbox-manager)" >/dev/null
sleep 2
dc start sandbox-manager >/dev/null 2>&1
wait_for 90 "job $EX to fail sandbox_lost" is "SELECT j.status || '/' || j.failure_code FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE x.id = '$EX'" failed/sandbox_lost
wait_for 60 "run $RUN to finish" is "SELECT status FROM agent_runs WHERE id = '$RUN'" succeeded
is "SELECT error_code FROM tool_executions WHERE agent_run_id = '$RUN' AND tool_id = 'run_python'" sandbox_lost || fail "the tool didn't return sandbox_lost"
wait_for 90 "sandbox $EX to be reaped" sandbox_gone "$EX"
analysis_succeeds "Analyse a fourth time"
echo "   job sandbox_lost, sandbox reaped by the restarted manager, next analysis succeeded"
echo "   analysis durations (s): $(sql "SELECT string_agg(round(extract(epoch FROM ended_at - started_at))::text, ', ' ORDER BY created_at) FROM sandbox_executions")"
echo "PASS: AC-16 (b), (c), (d) on Compose"
