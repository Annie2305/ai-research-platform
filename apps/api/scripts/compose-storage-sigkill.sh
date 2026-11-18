#!/usr/bin/env bash
# AC-07 Compose-level process test (R-24): SIGKILL the job-worker container mid-pack, after the pack is uploaded and
# before its metadata commits, then check every committed version through the API after a restart.
#
#   apps/api/scripts/compose-storage-sigkill.sh        # from the repository root; needs Docker (Colima) and curl
#
# Runs in its own Compose project (and API port), with synthetic data, and removes it afterwards.
set -euo pipefail
cd "$(dirname "$0")/../../.."
P="arp-sigkill-$$"
export ARP_API_PORT="${ARP_API_PORT:-18090}"
API="http://127.0.0.1:${ARP_API_PORT}/api/v1"
WORK="$(mktemp -d)"
dc() { docker compose -p "$P" "$@"; }
sql() { dc exec -T postgres psql -U arp -d arp -tAc "$1"; }
cleanup() { docker rm -f "$P-doomed" "$P-survivor" >/dev/null 2>&1 || true; dc down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[process.argv[1]]))' "$1"; }

echo "== starting postgres, redis, s3 and api ($P)"
dc up -d --build --wait postgres redis s3 api >/dev/null
WB=$(curl -fsS -H 'x-dev-user: researcher' -H 'content-type: application/json' -d '{"name":"SIGKILL pack"}' "$API/workbenches" | json id)

echo "== writing 40 synthetic 10 KB CSV files to workbench $WB"
: > "$WORK/expected"
for i in $(seq 1 40); do
  { echo "id,value"; for r in $(seq 1 1000); do echo "$r,$(( (r * i * 7919) % 100000 ))"; done; } | head -c 10240 > "$WORK/f$i.csv"
  out=$(curl -fsS -H 'x-dev-user: researcher' -F "path=/sigkill/$i.csv" -F "file=@$WORK/f$i.csv" "$API/workbenches/$WB/files")
  echo "$(echo "$out" | json file_id) $(echo "$out" | json id) $(shasum -a 256 "$WORK/f$i.csv" | cut -d' ' -f1)" >> "$WORK/expected"
done

check_all() {
  while read -r file version sha; do
    got=$(curl -fsS -H 'x-dev-user: researcher' "$API/files/$file/versions/$version/content" | shasum -a 256 | cut -d' ' -f1)
    [ "$got" = "$sha" ] || fail "version $version: expected $sha, got $got"
  done < "$WORK/expected"
}

echo "== doomed job-worker: hangs after uploading a pack"
dc run -d --name "$P-doomed" -e STORAGE_TEST_FAULT=pack.after_upload:hang -e STORAGE_PACK_INTERVAL_MS=200 job-worker >/dev/null
for _ in $(seq 1 60); do docker logs "$P-doomed" 2>&1 | grep -q "storage test fault reached" && break; sleep 1; done
docker logs "$P-doomed" 2>&1 | grep -q "storage test fault reached" || fail "fault point not reached"
[ "$(sql "SELECT count(*) FROM storage_objects WHERE workbench_id='$WB' AND status='uploading'")" = 1 ] || fail "expected one uploading pack"
docker kill -s KILL "$P-doomed" >/dev/null
echo "   SIGKILLed; exit code $(docker inspect -f '{{.State.ExitCode}}' "$P-doomed")"

[ "$(sql "SELECT count(*) FROM file_versions WHERE workbench_id='$WB' AND storage_state<>'staged'")" = 0 ] || fail "versions changed state without a commit"
check_all
echo "   all 40 committed versions readable and verified after the kill"

echo "== restarted job-worker"
ORPHAN=$(sql "SELECT id FROM storage_objects WHERE workbench_id='$WB' AND status='uploading'")
dc run -d --name "$P-survivor" -e STORAGE_PACK_INTERVAL_MS=200 -e STORAGE_ORPHAN_GRACE_SECONDS=2 job-worker >/dev/null
for _ in $(seq 1 60); do
  [ "$(sql "SELECT status FROM storage_objects WHERE id='$ORPHAN'")" = deleted ] && [ "$(sql "SELECT count(*) FROM storage_objects WHERE workbench_id='$WB' AND kind='pack' AND status='verified'")" -ge 1 ] && break
  sleep 1
done
[ "$(sql "SELECT status FROM storage_objects WHERE id='$ORPHAN'")" = deleted ] || fail "orphan not detected and collected"
PACKED=$(sql "SELECT count(*) FROM file_versions WHERE workbench_id='$WB' AND storage_state='packed'")
[ "$PACKED" -ge 1 ] || fail "nothing packed after restart"
[ "$(sql "SELECT count(*) FROM (SELECT file_version_id FROM pack_entries GROUP BY 1 HAVING count(*)>1) d")" = 0 ] || fail "duplicate pack entries"
[ "$(sql "SELECT count(*) FROM file_versions WHERE workbench_id='$WB'")" = 40 ] || fail "duplicate versions"
[ "$(sql "SELECT count(*) FROM staged_blobs b JOIN file_versions v ON v.id=b.file_version_id WHERE v.workbench_id='$WB' AND v.storage_state<>'staged'")" = 0 ] || fail "staged bytes not cleaned up"
check_all
echo "PASS: $PACKED versions packed once, $((40 - PACKED)) below the minimum still staged, orphan collected, all 40 verified"
