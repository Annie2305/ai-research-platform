# arp Helm chart

Deploys the AI Research Platform to Kubernetes from the images the repository builds (`apps/api/Dockerfile`,
`apps/web/Dockerfile`). The contract it follows (commands, ports, health checks, environment, migrations) is
[`docs/architecture/deployment.md`](../../../docs/architecture/deployment.md). Phase 6 ticket 01.

## What it deploys

| Resource | Image and command | Notes |
|---|---|---|
| Deployment and Service `<fullname>-web` (3000) | web, `node apps/web/server.js` | The app origin. Probes: `GET /healthz`. |
| Deployment `<fullname>-api`, Services `<fullname>-api` (8080) and `<fullname>-content` (8081) | api, `tsx src/main.ts` | API and content origin, two listeners of one process. Readiness: `GET /healthz` on 8080 (503 when PostgreSQL is unreachable, so the pod leaves the Service without restarting). Startup and liveness: `GET /healthz` on 8081, which doesn't touch PostgreSQL. |
| Deployment `<fullname>-agent-worker` | api, `tsx src/agent-worker/main.ts` | No probes: process liveness. |
| Deployment `<fullname>-job-worker` | api, `tsx src/job-worker/main.ts` | No probes: process liveness. 1 replica recommended. |
| Job `<fullname>-migrate` | api, `tsx src/cli/migrate.ts up` | `pre-install,pre-upgrade` hook with the release's api image. Never the seed or `reset`. A failure fails the install or upgrade. The last Job is kept until the next one replaces it. |
| ConfigMaps (one per component), ServiceAccounts | | Plain configuration only. One service account for the api and workers (the pods that use the object store; annotate it for pod identity) and an unannotated `<fullname>-web` one, so web never gets the object-store role. |

`images.api.tag` feeds the api, both workers and migrate, so they always run the same build. The api and content
Services are always ClusterIP; only `web.service.type` is configurable. Ingress for the two origins and
NetworkPolicies are ticket 02.

## Values

Everything the company hasn't decided yet is a value; `values.schema.json` makes `helm install` fail when a required
one is missing. Required: `images.{api,web}.{repository,tag}`, `deploymentEnv`, `auth.mode`, `appOrigin`,
`contentOrigin`, `secrets.existingSecret`, `storage.s3.bucket`, `agentWorker.providerAttribution`, and outside
`deploymentEnv` local/ci also `modelEndpointAllowlist`. The schema refuses `auth.mode: dev` outside local/ci (dev auth
trusts any request) and, with dev auth, a `web.service.type` other than ClusterIP, `jobWorker.simulator.url` without its token Secret and key name, `storage.s3.existingSecret` without both key names, and the development-only storage variables
(`STORAGE_BACKEND`, `STORAGE_FS_ROOT`, `STORAGE_TEST_FAULT`) in `storage.policy`. The templates refuse equal app and
content origins (ADR-017).

**Secrets are referenced, never created.** The chart renders no Secret. Create these before installing:

| Value | Keys | Given to |
|---|---|---|
| `secrets.existingSecret` | `DATABASE_URL`, `REDIS_URL`, `LINEAGE_REDACTION_KEY` (key names: `secrets.keys`) | `DATABASE_URL`: api, workers, migrate. `REDIS_URL`: api, workers. `LINEAGE_REDACTION_KEY`: api. |
| `storage.s3.existingSecret` (optional) | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | api, workers. Leave empty for pod identity and annotate `serviceAccount.annotations`. |
| `agentWorker.modelSecrets.existingSecret` (optional) | the keys listed in `agentWorker.modelSecrets.names` (each `MODEL_SECRET_<NAME>`; required with the Secret) | agent-worker only, one `secretKeyRef` per name; other keys in the Secret are never imported. |
| `jobWorker.simulator.existingSecret` (with `simulator.url`) | `SIMULATOR_TOKEN` (`simulator.tokenKey`) | job-worker only. |

`storage.policy`, `library` and `python` take `NAME: "value"` maps (STORAGE_\*/TRASH_RETENTION_DAYS, LIBRARY_\*,
PYTHON_\*) given identically to the api and both workers, as deployment.md requires. Each component also has
`extraEnv` for plain settings the chart doesn't model. The templates refuse in it any name the chart sets itself
(`STORAGE_*` and `TRASH_RETENTION_DAYS` go through `storage.policy`, `LIBRARY_*` through `library`, `PYTHON_*` through
`python`, all applied to the api and both workers; the region through `storage.s3.region`), `SANDBOX_MANAGER_URL`
(see Known limits), values with credentials in a URL (`scheme://user:password@host`), and any secret name (`DATABASE_URL`, `REDIS_URL`,
`LINEAGE_REDACTION_KEY`, `AWS_*`, `MODEL_SECRET_*`, `SIMULATOR_TOKEN`, `SANDBOX_MANAGER_TOKEN`, and anything with
TOKEN, SECRET, PASSWORD or `_KEY`), since secrets come only by reference. Resource requests and limits are values per component; the
defaults are starting points, not measurements. A change to any ConfigMap rolls every Deployment (`checksum/config`);
a change to `serviceAccount` (for example its pod-identity annotation, injected at pod creation) rolls the api and
workers (`checksum/serviceaccount`).

## Pod security

Every pod and container: `runAsNonRoot`, `runAsUser`/`runAsGroup` 1000 (the images' `node` user), `seccompProfile:
RuntimeDefault`, `readOnlyRootFilesystem: true`, all capabilities dropped, `allowPrivilegeEscalation: false`, no
service-account token. Writable paths are `emptyDir` volumes, not exceptions to the read-only root:
- `/tmp` in every pod (tsx keeps its compile cache in the OS temp directory);
- `/app/apps/web/.next/cache` in web (the Next.js runtime cache).

## Local validation on kind

`deploy/kind/up.sh` builds `arp-api:kind` and `arp-web:kind`, tags each with its image ID (`kind-<12 hex>`, so a
changed build rolls the pods and an unchanged one doesn't; `ARP_SKIP_BUILD=1` reuses the last build's tags), creates
the kind cluster (`ARP_KIND_CLUSTER`, default `arp`), loads the images,
installs the dev-only PostgreSQL 17, Redis 7 (with a password) and SeaweedFS (the bucket created) from
`deploy/kind/manifests/` (the pinned images of `compose.yaml`), creates the `arp-dev-secrets` Secret from throwaway
local-only values, installs this chart with `deploy/kind/values-kind.yaml`, loads the synthetic seed (a dev-only Job,
not part of the chart) and waits for every pod. Only `values-kind.yaml` sets `DEPLOYMENT_ENV=local` and dev auth.

```sh
deploy/kind/up.sh                                                  # ARP_SKIP_BUILD=1 reuses the built images
kubectl --context kind-arp -n arp port-forward svc/arp-web 3000:3000
kubectl --context kind-arp -n arp port-forward svc/arp-content 8081:8081   # file previews
kind delete cluster --name arp
```

Chat works there with the scripted development model the seed configures; no model key is needed.

Dev-only differences from a real deployment:
- The dependency pods (PostgreSQL, Redis, SeaweedFS) don't follow the chart's pod-security rules: they run as the
  images' own users: PostgreSQL and Redis as 999, SeaweedFS as root (its image sets no user); only Redis has a read-only root.
- Open the app only after `up.sh` prints Ready. On a fresh database, a request that arrives before the seed has run
  provisions `dev:researcher` with a generated ID, and the seed then fails on its fixed ID
  (`apps/api/src/db/dev-seed.ts`). If that happens, delete the cluster and run `up.sh` again.
- PostgreSQL and SeaweedFS keep their data on PVCs (kind's local-path class) for the life of the cluster. Redis has
  no persistence: a Redis restart loses queued runs and live event streams.

## Known limits

- **No sandbox-manager.** Its production runtime is undecided (ticket 06, gate G1), so it is not in the chart and
  `SANDBOX_MANAGER_URL` is unset. The job-worker starts anyway; `run_python` jobs never start and end with
  `queue_timeout` after `PYTHON_QUEUE_WAIT_BUDGET_S` (a cancelled one ends at once). Set
  `python.PYTHON_EXECUTION_ENABLED: "false"` to turn the tool off instead (`tool_disabled`).
- **No OIDC yet.** `AUTH_MODE=dev` is the only mode and is refused outside local/ci, so the API can't start in a
  company environment until ticket 04.
- **No Ingress or NetworkPolicies** (ticket 02). The Mock Simulator is never deployed; `jobWorker.simulator.url`
  points at the real Simulator Service once its adapter exists (ticket 07).
- The content Service selects the api pods, so it shares their readiness: during a PostgreSQL outage the content
  origin (previews) goes out of service too, although its own `/healthz` doesn't need the database. To revisit with
  the Ingress in ticket 02.
- The migrate hook runs `up` before the new pods start; a migration that removes something still needs the release
  steps in deployment.md › Migrations.
