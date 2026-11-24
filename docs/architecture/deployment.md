# Deployment

How the platform runs as containers today (Docker Compose), and what the company's Kubernetes needs (ticket 44).
Production target (Product Owner, 2026-11-14): the company's Kubernetes. The company's CI/CD builds the images from
source, and SSO is probably OIDC (F-29, unconfirmed). Helm charts, Kubernetes manifests, production secrets and SSO
are Phase 6. This page lists what they will need.

## Images

Build images from the repository root. The API and web use the committed npm lockfile.

| Image | Dockerfile | Runs |
|---|---|---|
| **api** | `apps/api/Dockerfile` | One image, four commands. TypeScript runs through `tsx`, with no build step. The working directory is `/app/apps/api`; give commands with the absolute `tsx` path, because `node_modules/.bin` isn't on `PATH`:<br>• **api** (default `CMD`): `["/app/node_modules/.bin/tsx", "src/main.ts"]`. The platform API on 8080 and the content origin on 8081, as two listeners in one process.<br>• **agent-worker**: `["/app/node_modules/.bin/tsx", "src/agent-worker/main.ts"]`. Agent runs from the Redis queue.<br>• **job-worker**: `["/app/node_modules/.bin/tsx", "src/job-worker/main.ts"]`. Storage packing, cleanup and orphan GC, purging expired tokens and idempotency keys, and simulation jobs (ticket 22; the only Simulator Service client). It also seeds the built-in Domain Bundles from `apps/api/domain-bundles` (copied into the image) once the simulator has reported its parameter schema (ticket 34). The punderfill adapter will live here too.<br>• **migrate**: `["/app/node_modules/.bin/tsx", "src/cli/migrate.ts", "up"]`. A one-shot job (see [Migrations](#migrations)). |
| **web** | `apps/web/Dockerfile` | `node apps/web/server.js`: the Next.js `output: "standalone"` server on 3000. It serves the UI and proxies same-origin `/api` requests to the API. |
| **mock-simulator** | `apps/mock-simulator/Dockerfile` | `python -m mock_simulator`: development and CI only. Uses the pinned Python requirements and the platform OpenAPI document. Runs as `1000:1000` on the internal Compose `sim` network. |

The API and web images:
- use `node:22.22.0-bookworm-slim`, pinned;
- run as the image's `node` user, by number (`USER 1000:1000`), so Kubernetes `runAsNonRoot` can verify it;
- make no network calls at runtime, other than to the services configured below.

The web build uses the network only for `npm ci` (AP-06). There is no `next/font/google`, telemetry is off, and
`next build` fetches nothing. Ticket 44 verified this by re-running the build stage with `docker run --network none`.

### Building from a clean checkout

```sh
docker build -f apps/api/Dockerfile -t arp-api .
docker build -f apps/web/Dockerfile -t arp-web .
docker build -f apps/mock-simulator/Dockerfile -t arp-mock-simulator .  # development and CI only
# Company CI: its internal base image and npm mirror (the defaults are the public ones).
docker build -f apps/web/Dockerfile \
  --build-arg BASE_IMAGE=<registry>/node:22.22.0-bookworm-slim \
  --build-arg NPM_REGISTRY=https://<npm-mirror>/ -t arp-web .
```

- **`BASE_IMAGE`** is used for every stage. Keep the same Node line.
- **`NPM_REGISTRY`**: npm rewrites the lockfile's `registry.npmjs.org` URLs to this mirror. The integrity hashes still
  apply.
- The Dockerfiles have no `# syntax=` line, so the build pulls nothing from Docker Hub except `BASE_IMAGE`.
- The whole app runs locally with `docker compose up --build`: web on http://localhost:3000, synthetic data, dev auth.

The web image is the same for every environment. Its API and content-origin settings are runtime variables, read
per request by `app/api/[...path]/route.ts` and `proxy.ts` (`lib/api-backend.ts`). Nothing is baked in at build time.

## Services and ports

| Service | Port | Exposure | Health check | Replicas |
|---|---|---|---|---|
| web | 3000 | Ingress, the **app origin** (for example `https://arp.<company>`) | `GET /healthz` → 200 (this process only) | Stateless; any number |
| mock-simulator | 8080 | Internal Compose `sim` network with the job-worker | `GET /v1/health` → 200 | 1, with an in-memory run store |
| api | 8080 | Cluster-internal, reached by web only. The browser uses web's `/api` proxy. | `GET /healthz` → 200, or 503 when PostgreSQL is unreachable | Stateless; any number |
| api, content origin | 8081 | Ingress, the **content origin**: a separate registrable domain (ADR-017, security-boundaries §5.1) | `GET /healthz` on 8081 → 200 | The same pods as api |
| agent-worker | none | No inbound traffic | No HTTP endpoint. It logs `agent-worker started`; use process liveness. Runs hold leases, so a lost worker's runs fail as `worker_lost`. | Any number (`AGENT_WORKER_CONCURRENCY` runs each) |
| job-worker | none | No inbound traffic | No HTTP endpoint. It logs `job-worker started`, then `storage metrics` after every pass, and `domain bundles seeded` once per start (`domain bundle seeding failed` is an error: fix the data and redeploy). Safe to SIGKILL (AC-07); simulation jobs are leased, so another job-worker continues them. | 1 recommended |
| migrate | none | No inbound traffic | Exit code 0 | One-shot |

Ingress must allow request bodies of at least 50 MiB plus multipart overhead on the app origin (uploads). It must not
buffer `text/event-stream` responses (`/api/v1/agent-runs/{id}/events`); the API already sends
`Cache-Control: no-transform`.

## Environment variables

**Secret** marks values that belong in a Kubernetes Secret. Unmarked values are plain configuration.
"local/ci" means `DEPLOYMENT_ENV` is `local` or `ci`. Every development-only fallback below is refused outside
local/ci.

### api (also the content origin)

| Variable | Required | Notes |
|---|---|---|
| `DEPLOYMENT_ENV` | yes | `local`, `ci`, or the environment name (for example `staging`, `production`). Anything other than local/ci turns off dev auth, the synthetic seed, the filesystem store and test hooks. |
| `AUTH_MODE` | yes | Only `dev` exists, and it is refused outside local/ci. **The API can't start in a company environment until OIDC is built (F-29, Phase 6).** |
| `DEV_AUTH_DEFAULT_USER` | local/ci | The user a request gets when it has no `x-dev-user` header. |
| `DATABASE_URL` | yes, **secret** | PostgreSQL connection string, including credentials. |
| `REDIS_URL` | yes, **secret** if it holds a password | The agent-run queue and run event streams. |
| `LINEAGE_REDACTION_KEY` | yes outside local/ci, **secret** | At least 32 characters. The HMAC key for redacted lineage references (ADR-020). The idempotency digest secret is derived from it too (ticket 38), so rotating it invalidates the stored replay digests (24 h). |
| `API_HOST`, `API_PORT` | no | Default `0.0.0.0`, `8080`. |
| `CONTENT_PORT` | no | Default `8081`. Must differ from `API_PORT`. |
| `CONTENT_ORIGIN` | yes in production | The public content origin, for example `https://arp-content.<company>`. Preview URLs use it. |
| `APP_ORIGIN` | yes in production | The public app origin, for example `https://arp.<company>`. The only origin allowed to frame previews. It must differ from `CONTENT_ORIGIN`. |
| `MODEL_ENDPOINT_ALLOWLIST` | yes outside local/ci | Comma-separated origins of the approved model endpoints (the LiteLLM gateway, ticket 39). |
| `LOG_LEVEL` | no | Default `info`. |
| Storage, Library | see below | |

### agent-worker

| Variable | Required | Notes |
|---|---|---|
| `DEPLOYMENT_ENV`, `DATABASE_URL` (**secret**), `REDIS_URL`, `MODEL_ENDPOINT_ALLOWLIST` | as for api | |
| `AGENT_PROVIDER_ATTRIBUTION` | yes | `none` or `pi-default`. No default (D-01). |
| `MODEL_SECRET_<NAME>` | per catalogue model, **secret** | The model keys that catalogue entries reference as `env:MODEL_SECRET_<NAME>`, read per request. Only the agent-worker needs them. |
| `AGENT_WORKER_CONCURRENCY` | no | Default 4. |
| `RUN_LEASE_SECONDS`, `RUN_EVENTS_RETENTION_SECONDS` | no | Defaults 30 and 3600. |
| `AGENT_DEV_STREAM_DELAY_MS`, `AGENT_DEV_TOOL_DELAY_MS` | no | Scripted development model only. |
| Storage, Library | see below | File tools read and write through Unified File Storage. |

### job-worker

| Variable | Required | Notes |
|---|---|---|
| `DEPLOYMENT_ENV`, `DATABASE_URL` (**secret**) | yes | |
| `STORAGE_PACK_INTERVAL_MS` | no | Default 10000. |
| `SIMULATOR_URL`, `SIMULATOR_TOKEN` (**secret** outside the synthetic Compose setup) | for simulation jobs | The job-worker is the only Simulator Service client (ticket 22, ADR-024). `SIMULATOR_TOKEN` is required with `SIMULATOR_URL`. Without `SIMULATOR_URL`, simulation jobs stay queued and submissions answer `simulator_unavailable` until a job-worker has reported the simulator's capabilities, and the built-in Domain Bundles aren't seeded (their presets are validated against the simulator's parameter schema). |
| `REDIS_URL` | for workbench events | Simulation job status and committed outputs on the workbench event stream. Without it, nothing is published (clients re-list). |
| `SIMULATION_POLL_INTERVAL_MS` | no | Default 1000 (≥ 100). Simulation pass interval: submit, forward cancels, poll, commit outputs. |
| `SIMULATION_TIMEOUT_S` | no | Default 3600. Sent as `timeout_s` with every run; the platform gives up 120 s after it (`timeout`). |
| Storage | see below | |

### mock-simulator (development and CI)

The mock receives `SIMULATOR_TOKEN_SHA256` (a verifier). When overriding the synthetic Compose token, supply the
matching SHA-256 value. `MOCK_SIMULATOR_HOST` defaults to loopback and is set to `0.0.0.0` inside the isolated
Compose container. `MOCK_SIMULATOR_PORT` defaults to 8080. The image sets `SIMULATOR_OPENAPI_PATH` to the copied
contract file.

### migrate

`DATABASE_URL` (**secret**). `DEPLOYMENT_ENV` matters only for `reset` and the seed, which are local/ci only.

### Storage (api, agent-worker and job-worker: identical values)

| Variable | Required | Notes |
|---|---|---|
| `STORAGE_BACKEND` | yes outside local/ci | `s3`. `filesystem` (`STORAGE_FS_ROOT`) is local/ci only. |
| `S3_BUCKET`, `S3_REGION` | with s3 | `S3_REGION` defaults to `us-east-1`. |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | no | For S3-compatible stores. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | **secret**, unless pod identity is used | Credentials come from the AWS SDK default chain, so IRSA or web identity works without these variables. |
| `STORAGE_MIN_OBJECT_BYTES`, `STORAGE_OBJECT_MARGIN_BYTES`, `STORAGE_PACK_MAX_BYTES`, `STORAGE_STAGING_MAX_BYTES`, `STORAGE_STAGING_WORKBENCH_MAX_BYTES`, `STORAGE_RETENTION_SLA_SECONDS`, `STORAGE_ORPHAN_GRACE_SECONDS` | no | Policy. Defaults and meaning: README › Object storage and packing. |
| `STORAGE_TEST_FAULT` | never | A test hook, refused outside local/ci. |

The bucket also needs an AbortIncompleteMultipartUpload lifecycle rule (README).

### Library caps (api, agent-worker and job-worker: identical values)

`LIBRARY_PROMPT_MAX_BYTES`, `LIBRARY_SYSTEM_MAX_BYTES`, `LIBRARY_MAX_TOOLS` and `LIBRARY_MAX_WORKBENCH_ITEMS`, all
optional (D-09 defaults). The job-worker registers the built-in Domain Bundles (ticket 34) under these caps, so give it
the same values; Compose sets none, so all three use the defaults.

### web

| Variable | Required | Notes |
|---|---|---|
| `PLATFORM_API_URL` | yes | The API's cluster-internal URL, for example `http://arp-api:8080`. `/api` routes the real API implements go here. |
| `MOCK_API_URL` | yes, while the mock exists | Every other `/api` route goes here. Set it to the same API URL (as Compose does): unimplemented routes then get the API's 404. |
| `NEXT_PUBLIC_CONTENT_ORIGIN` | yes | The public content origin, for the app CSP (`frame-src`, `img-src`). Same value as the API's `CONTENT_ORIGIN`. Despite the prefix, it is read at runtime by the server and never compiled into the browser bundle. |
| `PORT`, `HOSTNAME` | no | Image defaults `3000`, `0.0.0.0`. |

## Migrations

Migrations are versioned SQL files in `apps/api/migrations` (`0001` to `0016` today).
`/app/node_modules/.bin/tsx src/cli/migrate.ts up`, run in the api image's working directory `/app/apps/api`, applies
the pending ones in order, then publishes the builtin tool definitions. It is safe to run again when nothing is
pending.

- **Compose:** the `migrate` service runs `up`, then the synthetic seed (local only). The API and both workers wait
  for it to complete successfully.
- **Kubernetes:** a `Job` (for example a Helm pre-upgrade hook) runs `up` with the api image and the same version as
  the release, before the new api and worker pods start. An init container on the api Deployment works too, but then
  every replica runs it. Never run the seed or `reset` there: both refuse outside local/ci.
- Roll out new code only after its migrations. During a rolling update, old pods briefly run against the new
  schema. A migration that removes something (0013 dropped the `folder_paths` view) needs the old version stopped
  first, or a two-step release.

## Stateful dependencies

Company IT will most likely provide these as managed services. Compose runs local stand-ins.

| Dependency | Used by | Compose stand-in | Notes |
|---|---|---|---|
| PostgreSQL 17 | api, agent-worker, job-worker, migrate | `postgres:17.6-bookworm` | The system of record. Needs backups (Phase 6 gate). |
| Redis 7 | api, agent-worker, job-worker | `redis:7.4.5-bookworm` | The agent-run queue (BullMQ), run event streams (ADR-008) and workbench event streams (ticket 22). Loss means losing queued runs and live streams, not records. |
| S3 | api, agent-worker, job-worker | SeaweedFS `chrislusf/seaweedfs:3.97` plus a one-shot `s3-init` job that creates the bucket | Unified File Storage (ADR-003). Pre-provision the bucket in production. |

## Auth: replacing dev auth with OIDC

The seam is `Authenticator = (headers) => Promise<Principal>` (`apps/api/src/identity/dev-auth.ts`). One `onRequest`
hook calls it for every `/api/v1` route (`app.ts`). Routes and handlers only see `req.principal`. OIDC (Authorization
Code with PKCE, sessions handled by the API) can replace it without changing any existing route: an authenticator
that resolves the `arp_session` cookie to a user. The browser sends the cookie on same-origin `/api` calls and on the
run-event `EventSource`, and web's proxy forwards `Cookie` and `Set-Cookie` unchanged.

Places that need more than swapping the authenticator. All of them add something; none changes an existing route.
- **Config:** `loadConfig` accepts only `AUTH_MODE=dev`. It needs an `oidc` mode with its settings (issuer, client
  ID, **secret** client secret, redirect URI) and a session secret or store.
- **New routes:** login, callback and logout (for example `/api/v1/auth/*`) must sit *outside* the authenticated
  scope, like `/api/v1/downloads/{token}`. They must also be added to `REAL_API_ROUTES` in `apps/web/lib/api-backend.ts`.
- **CSRF:** dev auth is *ambient*. A request without an `x-dev-user` header acts as `DEV_AUTH_DEFAULT_USER` (the
  Compose stack's `researcher`). So any page the developer visits can send a cross-origin form POST that acts as that
  user on a reachable port. Dev auth is therefore local and CI only, and Compose binds every published port (web,
  API, content origin) to `127.0.0.1`. Don't publish them on other interfaces. Checking browser writes by origin, and
  CSRF protection in general, is part of the OIDC work: cookie sessions need `SameSite` plus an Origin check against
  `APP_ORIGIN` on unsafe methods.
- **Provisioning:** just-in-time user creation is in `findOrProvisionUser`, which is private to the dev
  authenticator. OIDC needs it shared, keyed by `oidc:<sub>`, and must update the display name and
  `is_platform_admin` from claims at login. Today `is_platform_admin` only changes in the database.
- **Web app:** the UI has no sign-in redirect. A 401 currently shows as an error. It needs a "session expired, sign
  in" path to the login route.
- **Content origin:** no change. It must stay cookie-free on a separate registrable domain, so the session cookie is
  never sent to it.

## Open questions for company IT

1. **OIDC provider (F-29):** which provider and issuer. Which claims carry the stable user ID (`sub`?), the display
   name, and the group that grants Platform Admin. Token lifetimes, and whether logout must be propagated.
2. **Registry and mirrors:** the internal registry path for `node:22.22.0-bookworm-slim` (`BASE_IMAGE`), the npm
   mirror URL (`NPM_REGISTRY`), and where CI pushes the two images.
3. **Ingress and domains:** the app origin and the separate content origin. ADR-017 needs a second origin on a
   different registrable domain, with TLS for both. Body size limits (≥ 50 MiB uploads) and no buffering for SSE.
4. **Egress:** rules from the agent-worker to the LiteLLM gateway
   (ticket 39). Its URL, the header name, and whether that header's value is a secret are still open. No other
   egress is needed.
5. **Simulator (punderfill):** the real Simulator Service is the vendor's `punderfill` (ClusterIP, HTTP, no auth,
   NetworkPolicy only). It will be reached through an adapter in the job-worker (decided 2026-11-21, ticket 21).
   - A NetworkPolicy so that only the job-worker can reach punderfill.
   - The S3 buckets and IAM for punderfill's inputs and outputs (the adapter uploads the inputs and downloads and
     verifies the outputs).
   - The Mock Simulator exists only for development. It is not deployed.
6. **Sandbox runtime (RA-01, Phase 6):** the approval path for the production sandbox runtime behind `run_python`,
   and re-running AC-13 on it. The Compose runtime socket is accepted for the MVP only.
7. **Managed services:** PostgreSQL 17 (with backups), Redis 7 and S3 (with the AbortIncompleteMultipartUpload
   lifecycle rule). How secrets are delivered (Kubernetes Secrets, Vault, …), and whether pods get S3 access by
   workload identity or by static keys.
