# 01: Helm chart, verified on a local kind cluster

**What to build:** A Helm chart that deploys the platform to Kubernetes from the images the repo already builds, and proof that it runs on a local `kind` cluster. Everything the company hasn't told us yet (registry, domains, database, S3, secrets) is a value in `values.yaml`, never hard-coded. Product Owner, 2026-12-13: the chart and the local validation are one ticket; an unverified chart doesn't count as done.

The contract the chart must follow is `docs/architecture/deployment.md`: images and commands, ports, health checks, every environment variable (and which are secrets), migrations.

**Blocked by:** None

**Status:** ready-for-agent

- [ ] `deploy/helm/arp/` with `Chart.yaml`, `values.yaml` and a `values.schema.json` that rejects a missing required value at `helm install` time.
- [ ] Deployments for **web**, **api** (ports 8080 and 8081), **agent-worker** and **job-worker**. The api image runs the three API-side commands (deployment.md › Images); one image tag value feeds all three.
- [ ] **migrate** as a Job with the `pre-install,pre-upgrade` Helm hooks, using the api image of the same release. It runs `up` only; the seed and `reset` never run in the chart.
- [ ] Services for web (3000), api (8080) and the content origin (8081). Ingress is ticket 02.
- [ ] Configuration in a ConfigMap. Secret values (`DATABASE_URL`, `REDIS_URL` with a password, `LINEAGE_REDACTION_KEY`, S3 keys, model secrets) only by reference to an existing Secret (`existingSecret`-style values). The chart never creates a Secret holding real values.
- [ ] Every pod: `runAsNonRoot`, `runAsUser: 1000`, `readOnlyRootFilesystem` where the image allows it (note any exception), all capabilities dropped, `allowPrivilegeEscalation: false`, resource requests and limits as values.
- [ ] Probes: web and api `GET /healthz` (api 503 when PostgreSQL is unreachable must be a readiness failure, not a restart loop); the workers use process liveness, as deployment.md says.
- [ ] The **sandbox-manager is not in the chart**. Its production runtime is undecided (ticket 06, G1). With `SANDBOX_MANAGER_URL` unset the job-worker starts and Python jobs end with `queue_timeout` (`apps/api/src/job-worker/main.ts`). Record this in the chart's README as a known limit.
- [ ] Local validation on `kind` (or `k3d`): a separate `values-kind.yaml` plus dev-only manifests for PostgreSQL 17, Redis 7 and an S3-compatible store with the bucket created. Use plain manifests with the same pinned images as `compose.yaml`; no third-party chart dependencies. Only `values-kind.yaml` sets `DEPLOYMENT_ENV=local` and dev auth. The production values must not, because dev auth trusts any request (deployment.md › Auth).
- [ ] A script (for example `deploy/kind/up.sh`) that creates the cluster, loads the locally built images, installs the dev dependencies and the chart, and waits for every pod to be ready.
- [ ] Evidence on kind: `helm lint` and `helm template` clean; migrate Job completes; every pod ready; through a port-forward to web, `/healthz` 200, `/api/v1/me` 200, an upload and a download, and a chat run reaching the agent-worker. A `helm upgrade` re-runs migrate and rolls the pods.

## Comments
