#!/usr/bin/env bash
# Local Kubernetes validation of the Helm chart (Phase 6 ticket 01): creates a kind cluster, loads the locally built
# images, installs ingress-nginx (pinned, on 127.0.0.1:18080 only), the dev-only dependencies (PostgreSQL 17, Redis 7,
# SeaweedFS with the bucket) and the chart with values-kind.yaml (both Ingresses and the NetworkPolicies, ticket 02),
# loads the synthetic seed, and waits until every pod is ready. Safe to run again: it reuses the cluster and upgrades
# the release (which re-runs the migrate hook).
#
#   deploy/kind/up.sh                     # build the images, then everything else
#   ARP_SKIP_BUILD=1 deploy/kind/up.sh    # reuse the last build (arp-api:kind, arp-web:kind)
#   kind delete cluster --name arp        # remove it all
#
# Synthetic data and throwaway local-only credentials (like compose.yaml); dev auth trusts any request, so the stack is
# reachable only on 127.0.0.1 (the Ingress port of cluster.yaml, or kubectl port-forward).
set -euo pipefail

CLUSTER="${ARP_KIND_CLUSTER:-arp}"
NAMESPACE="${ARP_NAMESPACE:-arp}"
RELEASE=arp  # values-kind.yaml and the printed Service names assume it
CTX="kind-${CLUSTER}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
KIND_DIR="${ROOT}/deploy/kind"
HTTP_PORT=18080  # cluster.yaml's hostPort on 127.0.0.1; values-kind.yaml's ingress.port
# ingress-nginx's kind manifest, pinned to a release and checked against its SHA-256 before it is applied. The upstream
# project is retired (repository archived 2026-03; controller-v1.15.1 is its last release): local validation only.
INGRESS_NGINX_URL=https://raw.githubusercontent.com/kubernetes/ingress-nginx/controller-v1.15.1/deploy/static/provider/kind/deploy.yaml
INGRESS_NGINX_SHA256=2a3ae008c8786431115502644e77ab398fdebfb721a5d1195ed3089cde3299df

log() { printf '\n==> %s\n' "$*"; }
k() { kubectl --context "$CTX" -n "$NAMESPACE" "$@"; }

for tool in docker kind kubectl helm curl shasum; do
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
  kind create cluster --name "$CLUSTER" --config "${KIND_DIR}/cluster.yaml" --wait 180s
fi
# A cluster created before cluster.yaml existed has no loopback port for the Ingress.
ports="$(docker port "${CLUSTER}-control-plane" 80/tcp 2>/dev/null || true)"
if [[ "$ports" != "127.0.0.1:${HTTP_PORT}" ]]; then
  echo "cluster ${CLUSTER} doesn't publish the Ingress on exactly 127.0.0.1:${HTTP_PORT} (got: ${ports:-nothing});" \
    "delete it (kind delete cluster --name ${CLUSTER}) and run this again" >&2
  exit 1
fi

# Only the locally built images. The dev dependencies (the pinned images of compose.yaml, named in manifests/) are
# pulled by the kind node itself: `kind load` can't import multi-platform images pulled from a registry.
log "Loading arp-api:${API_TAG} and arp-web:${WEB_TAG} into the cluster"
kind load docker-image --name "$CLUSTER" "arp-api:${API_TAG}" "arp-web:${WEB_TAG}"

log "ingress-nginx (controller-v1.15.1)"
manifest_dir="$(mktemp -d)"
trap 'rm -rf "$manifest_dir"' EXIT
curl -fsSL -o "${manifest_dir}/ingress-nginx.yaml" "$INGRESS_NGINX_URL"
echo "${INGRESS_NGINX_SHA256}  ${manifest_dir}/ingress-nginx.yaml" | shasum -a 256 -c - >/dev/null \
  || { echo "ingress-nginx manifest checksum mismatch" >&2; exit 1; }
kubectl --context "$CTX" apply -f "${manifest_dir}/ingress-nginx.yaml"
# The admission webhook must work before the chart's Ingresses are created: its CA bundle is patched in by the
# manifest's admission Jobs. Wait for the bundle, not the Jobs: they delete themselves once complete
# (ttlSecondsAfterFinished: 0), so on a re-run `kubectl wait job` can race their deletion.
kubectl --context "$CTX" -n ingress-nginx rollout status deployment/ingress-nginx-controller --timeout=300s
for _ in $(seq 1 150); do
  ca="$(kubectl --context "$CTX" get validatingwebhookconfiguration ingress-nginx-admission \
    -o jsonpath='{.webhooks[0].clientConfig.caBundle}' 2>/dev/null || true)"
  [[ -n "$ca" ]] && break
  sleep 2
done
[[ -n "$ca" ]] || { echo "ingress-nginx admission webhook has no CA bundle after 300 s" >&2; exit 1; }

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

Ready, on 127.0.0.1 only:
  app origin      http://arp.localhost:${HTTP_PORT}
  content origin  http://arp-content.localhost:${HTTP_PORT}   (only /p/ and /healthz)
Remove everything: kind delete cluster --name ${CLUSTER}
EOF
