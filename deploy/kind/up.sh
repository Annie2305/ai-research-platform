#!/usr/bin/env bash
# Local Kubernetes validation of the Helm chart (Phase 6 ticket 01): creates a kind cluster, loads the locally built
# images, installs the dev-only dependencies (PostgreSQL 17, Redis 7, SeaweedFS with the bucket) and the chart with
# values-kind.yaml, loads the synthetic seed, and waits until every pod is ready. Safe to run again: it reuses the
# cluster and upgrades the release (which re-runs the migrate hook).
#
#   deploy/kind/up.sh                     # build the images, then everything else
#   ARP_SKIP_BUILD=1 deploy/kind/up.sh    # reuse the last build (arp-api:kind, arp-web:kind)
#   kind delete cluster --name arp        # remove it all
#
# Synthetic data and throwaway local-only credentials (like compose.yaml); dev auth trusts any request, so only reach
# the stack through kubectl port-forward on 127.0.0.1.
set -euo pipefail

CLUSTER="${ARP_KIND_CLUSTER:-arp}"
NAMESPACE="${ARP_NAMESPACE:-arp}"
RELEASE=arp  # values-kind.yaml and the printed Service names assume it
CTX="kind-${CLUSTER}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
KIND_DIR="${ROOT}/deploy/kind"

log() { printf '\n==> %s\n' "$*"; }
k() { kubectl --context "$CTX" -n "$NAMESPACE" "$@"; }

for tool in docker kind kubectl helm; do
  command -v "$tool" >/dev/null || { echo "missing: $tool" >&2; exit 1; }
done

# The last build is arp-api:kind / arp-web:kind. Each image is also tagged with its image ID (kind-<12 hex>), and the
# chart is installed with those tags: a rebuild with changes gives new tags, so an upgrade rolls the pods onto it;
# an unchanged rebuild (or ARP_SKIP_BUILD=1) keeps the tags, and nothing rolls.
if [[ "${ARP_SKIP_BUILD:-0}" != 1 ]]; then
  log "Building arp-api and arp-web"
  docker build -f "${ROOT}/apps/api/Dockerfile" -t arp-api:kind "$ROOT"
  docker build -f "${ROOT}/apps/web/Dockerfile" -t arp-web:kind "$ROOT"
fi
build_tag() {
  local id
  id="$(docker image inspect -f '{{.Id}}' "$1:kind")" || { echo "no $1:kind image: build it (run without ARP_SKIP_BUILD)" >&2; exit 1; }
  id="${id#sha256:}"
  echo "kind-${id:0:12}"
}
API_TAG="$(build_tag arp-api)"
WEB_TAG="$(build_tag arp-web)"
docker tag arp-api:kind "arp-api:${API_TAG}"
docker tag arp-web:kind "arp-web:${WEB_TAG}"

# No `| grep -q` under pipefail anywhere: grep -q exits at the first match, and the writer's SIGPIPE (141) would fail
# the pipeline. Capture the output first, then match it.
clusters="$(kind get clusters 2>/dev/null)"
if ! grep -qx "$CLUSTER" <<<"$clusters"; then
  log "Creating kind cluster ${CLUSTER}"
  kind create cluster --name "$CLUSTER" --wait 180s
fi

# Only the locally built images. The dev dependencies (the pinned images of compose.yaml, named in manifests/) are
# pulled by the kind node itself: `kind load` can't import multi-platform images pulled from a registry.
log "Loading arp-api:${API_TAG} and arp-web:${WEB_TAG} into the cluster"
kind load docker-image --name "$CLUSTER" "arp-api:${API_TAG}" "arp-web:${WEB_TAG}"

log "Namespace ${NAMESPACE} and the dev Secret (throwaway local-only values)"
kubectl --context "$CTX" create namespace "$NAMESPACE" --dry-run=client -o yaml | kubectl --context "$CTX" apply -f -
k create secret generic arp-dev-secrets --dry-run=client -o yaml \
  --from-literal=POSTGRES_PASSWORD=arp-local-only \
  --from-literal=REDIS_PASSWORD=arp-local-only-redis \
  --from-literal=DATABASE_URL=postgres://arp:arp-local-only@arp-postgres:5432/arp \
  --from-literal=REDIS_URL=redis://:arp-local-only-redis@arp-redis:6379 \
  --from-literal=LINEAGE_REDACTION_KEY=arp-local-only-lineage-key-not-a-secret \
  --from-literal=AWS_ACCESS_KEY_ID=arp-local \
  --from-literal=AWS_SECRET_ACCESS_KEY=arp-local-only \
  | k apply -f -

log "Dev dependencies: PostgreSQL, Redis, SeaweedFS"
k apply -f "${KIND_DIR}/manifests/postgres.yaml" -f "${KIND_DIR}/manifests/redis.yaml" -f "${KIND_DIR}/manifests/s3.yaml"
for d in arp-postgres arp-redis arp-s3; do k rollout status "deployment/${d}" --timeout=300s; done

log "Bucket arp"
bucket_exists() {
  local out
  out="$(k exec deploy/arp-s3 -- sh -c "echo 's3.bucket.list' | weed shell -master=localhost:9333 2>/dev/null")" || return 1
  grep -qE '[[:space:]]arp[[:space:]]+size:' <<<"$out"
}
for _ in $(seq 1 30); do
  bucket_exists && break
  k exec deploy/arp-s3 -- sh -c "echo 's3.bucket.create -name arp' | weed shell -master=localhost:9333" >/dev/null 2>&1 || true
  sleep 2
done
bucket_exists || { echo "bucket arp was not created" >&2; exit 1; }

log "Chart ${RELEASE} (the migrate hook runs first)"
helm --kube-context "$CTX" upgrade --install "$RELEASE" "${ROOT}/deploy/helm/arp" -n "$NAMESPACE" \
  -f "${KIND_DIR}/values-kind.yaml" --set "images.api.tag=${API_TAG}" --set "images.web.tag=${WEB_TAG}" \
  --wait --timeout 10m "$@"

log "Synthetic dev seed (dev only, not part of the chart)"
k delete job arp-seed-dev --ignore-not-found
sed "s|image: arp-api:kind|image: arp-api:${API_TAG}|" "${KIND_DIR}/manifests/seed-dev-job.yaml" | k apply -f -
k wait --for=condition=complete job/arp-seed-dev --timeout=300s

log "Waiting for every pod"
k wait --for=condition=Ready pod -l "app.kubernetes.io/instance=${RELEASE}" --field-selector=status.phase=Running --timeout=300s
k wait --for=condition=Ready pod -l "app.kubernetes.io/part-of=arp-dev-deps" --field-selector=status.phase=Running --timeout=300s
k get pods -o wide

cat <<EOF

Ready. Reach the app through port-forwards (127.0.0.1 only):
  kubectl --context ${CTX} -n ${NAMESPACE} port-forward svc/${RELEASE}-web 3000:3000
  kubectl --context ${CTX} -n ${NAMESPACE} port-forward svc/${RELEASE}-content 8081:8081   # file previews
Then open http://localhost:3000. Remove everything: kind delete cluster --name ${CLUSTER}
EOF
