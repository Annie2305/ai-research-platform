# Deployment

How the platform runs as containers (Docker Compose locally, Kubernetes in the company), and what each part needs
(ticket 44). Production target (Product Owner, 2026-11-14): the company's Kubernetes. The company's CI/CD builds the
images from source, and SSO is probably OIDC (F-29, unconfirmed).

This page is the reference: images, commands, ports, health checks, environment variables and migrations. The Helm
chart that follows it is [`deploy/helm/arp/`](../../deploy/helm/arp/README.md) (Phase 6 tickets 01 and 02), and the
procedure from a fresh clone to a running release is the [deployment guide](deploy-guide.md) (ticket 03). SSO (ticket
04), the production sandbox runtime (06), the punderfill adapter (07) and the company CI (05) are still open; the
guide lists what that leaves unusable.

## Images

Build images from the repository root. The API and web use the committed npm lockfile.

| Image | Dockerfile | Runs |
|---|---|---|
| **api** | `apps/api/Dockerfile` | One image, four commands. TypeScript runs through `tsx`, with no build step. The working directory is `/app/apps/api`; give commands with the absolute `tsx` path, because `node_modules/.bin` isn't on `PATH`:<br>• **api** (default `CMD`): `["/app/node_modules/.bin/tsx", "src/main.ts"]`. The platform API on 8080 and the content origin on 8081, as two listeners in one process.<br>• **agent-worker**: `["/app/node_modules/.bin/tsx", "src/agent-worker/main.ts"]`. Agent runs from the Redis queue.<br>• **job-worker**: `["/app/node_modules/.bin/tsx", "src/job-worker/main.ts"]`. Storage packing, cleanup and orphan GC, purging expired tokens and idempotency keys, purging Trash entries past `TRASH_RETENTION_DAYS` (HC-06) and rewriting packs without their bytes, and simulation jobs (ticket 22; the only Simulator Service client). It also seeds the built-in Domain Bundles from `apps/api/domain-bundles` (copied into the image) once the simulator has reported its parameter schema (ticket 34). The punderfill adapter will live here too.<br>• **migrate**: `["/app/node_modules/.bin/tsx", "src/cli/migrate.ts", "up"]`. A one-shot job (see [Migrations](#migrations)). |
| **web** | `apps/web/Dockerfile` | `node apps/web/server.js`: the Next.js `output: "standalone"` server on 3000. It serves the UI and proxies same-origin `/api` requests to the API. |
| **mock-simulator** | `apps/mock-simulator/Dockerfile` | `python -m mock_simulator`: development and CI only. Uses the pinned Python requirements and the platform OpenAPI document. Runs as `1000:1000` on the internal Compose `sim` network. |
| **sandbox-manager** | `apps/sandbox-manager/Dockerfile` | `tsx src/main.ts`: the Sandbox Manager control API on 8080 (ticket 26, ADR-016). Only this workspace is installed, so the image has no database, object-store, queue or model client. It runs as UID 0 with every capability dropped, because the container runtime socket is root-owned (RA-01). Its control contract is versioned with the platform (1.1.0, ticket 36: the bundle's optional `args.json` for script tools): deploy the sandbox-manager image built from the same commit as the job-worker, since an older manager refuses a script tool call's bundle (`validation_failed`, the execution ends `sandbox_lost`). |
| **sandbox** (`arp-sandbox`) | `apps/sandbox-image/Dockerfile` | Never run as a service: the Sandbox Manager starts one container per `run_python` execution. Python 3.13.18 with the D-04 packages pinned in `apps/sandbox-image/requirements.txt` (wheels only, `--no-deps`, `pip check`); pip is removed. `/opt/arp/package-manifest.txt` and `/opt/arp/python-version` record what is installed; the manager reports the manifest's SHA-256 with the image digest (PR-8.5). Build args `BASE_IMAGE` (default `python:3.13.18-slim-bookworm`) and `PIP_INDEX_URL`. |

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
docker build -f apps/sandbox-manager/Dockerfile -t arp-sandbox-manager .
docker build -f apps/sandbox-image/Dockerfile -t arp-sandbox:py3.13-1 .   # pushed and referenced by digest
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
| job-worker | none | No inbound traffic | No HTTP endpoint. It logs `job-worker started`, then `storage metrics` after every pass (with `packs_compacted`), `trash entries purged` when the Trash purge removed something (`trash: purge postponed` names an entry it will retry later; `trash: purge failed` is an error, retried later too), `storage: pack emptied into staging` when compaction put a pack's few survivors back into staging, `storage: pack compaction postponed` when it couldn't take a pack now (retried after 15 minutes), and `domain bundles seeded` once per start (`domain bundle seeding failed` is an error: fix the data and redeploy). Safe to SIGKILL (AC-07); simulation jobs are leased, so another job-worker continues them. | 1 recommended |
| migrate | none | No inbound traffic | Exit code 0 | One-shot |
| sandbox-manager | 8080 | Internal Compose `sandbox-control` network with the job-worker only; no host port | `GET /healthz` → 200. At start it refuses an engine older than API 1.45, pins the image, proves the staging mount, and only then reaps what it left; it exits non-zero if any of that fails. Compose restarts it (`restart: unless-stopped`). | **1** per container host. It keeps no durable state: a restart (the same container) kills and reaps every sandbox it started, so no deadline outlives it, and running executions are lost (`sandbox_lost`). |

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
| `PYTHON_EXECUTION_ENABLED`, `PYTHON_DEFAULT_JOB_TIMEOUT_S`, `PYTHON_MAX_JOB_TIMEOUT_S`, `PYTHON_QUEUE_WAIT_BUDGET_S`, `PYTHON_COLLECTION_MARGIN_S`, `PYTHON_CANCEL_GRACE_S` | no | `run_python` (ticket 27; defaults true, 120, 600, 120, 60, 10). The tool waits up to `tool_timeout` = queue budget + job timeout + collection margin; `false` disables the tool (`tool_disabled`, the RA-01 expiry switch); the job-worker reads it too and then sends nothing more (an unsent job ends cancelled with a log). Checked at startup (exit 78). Same values as the job-worker. |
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
| `SANDBOX_MANAGER_URL`, `SANDBOX_MANAGER_TOKEN` (**secret** outside the synthetic Compose setup) | for Python jobs (ticket 27) | The job-worker is the Sandbox Manager's only client. The manager gets the token's SHA-256 (`SANDBOX_MANAGER_TOKEN_SHA256`), never the token; rotate the two together. |
| `PYTHON_POLL_INTERVAL_MS` | no | Default 500 (≥ 100). Python pass interval: start queued jobs, forward cancels, poll the manager, commit results. A cancel request (`job-control:*` on Redis) wakes it at once. |
| `PYTHON_JOB_LEASE_SECONDS` | no | Default 30 (≥ 3, at least three `PYTHON_POLL_INTERVAL_MS`, and lease + one poll interval + 10 s to commit `worker_lost` must fit in `PYTHON_COLLECTION_MARGIN_S`, so the waiting tool gets `worker_lost` before its own deadline; refused at start otherwise, naming the values). The lease on a Python job this job-worker works on, renewed every third of it by its own timer (independent of the pass loop), each job's row on its own without waiting on a locked row; a row another transaction has locked is renewed on a separate connection as soon as the lock is released. Lease writes use the database's `clock_timestamp()`. A job sent to the Sandbox Manager stays leased to its job-worker until it ends; if that lease expires (the job-worker was killed), the next job-worker ends the job `worker_lost` (recorded before anything else, so a retry keeps it), then deletes its sandbox, retrying the DELETE until the manager confirms (ticket 28, AC-16c). A job-worker stopped with SIGTERM releases its idle jobs at once and the others when their current step ends, and another job-worker continues them; that hand-off needs the release to be written (retried a few times; if it still fails, the job ends `worker_lost` when its lease expires). Compose forwards it with its default. |
| `PYTHON_QUEUE_WAIT_BUDGET_S`, `PYTHON_COLLECTION_MARGIN_S`, `PYTHON_MAX_CONCURRENT_PER_WORKBENCH`, `PYTHON_MAX_CONCURRENT_EXECUTIONS`, `PYTHON_DEFAULT_JOB_TIMEOUT_S`, `PYTHON_MAX_JOB_TIMEOUT_S` | no | Shared `run_python` settings (defaults 120, 60, 2, 4, 120, 600; see sandbox-manager › Limits): the job-worker ends a job queued past the budget with `queue_timeout`; the collection margin is a budget for upload, collection, download and commit, not a guaranteed completion time (the result download is given what remains of the margin counted from when the job-worker read the terminal status, on its own monotonic clock, or what remains to the job's deadline on the database's clock if that is shorter, but always at least 5 s, so it can run up to 5 s past the deadline; the terminal transaction can wait on locks); it holds jobs past the workbench's and the platform's concurrency caps, and keeps at most `PYTHON_MAX_CONCURRENT_EXECUTIONS` staged bundles or downloaded results in memory at once. Give the agent-worker, job-worker and manager the same values. Without `SANDBOX_MANAGER_URL`, no Python job starts; the job-worker ends a cancelled one at once and the others with `queue_timeout` after the budget. Compose forwards all of these (and `PYTHON_EXECUTION_ENABLED`, `PYTHON_CANCEL_GRACE_S`) to every service from one `x-python-env` anchor. |
| Storage | see below | |

### mock-simulator (development and CI)

The mock receives `SIMULATOR_TOKEN_SHA256` (a verifier). When overriding the synthetic Compose token, supply the
matching SHA-256 value. `MOCK_SIMULATOR_HOST` defaults to loopback and is set to `0.0.0.0` inside the isolated
Compose container. `MOCK_SIMULATOR_PORT` defaults to 8080. The image sets `SIMULATOR_OPENAPI_PATH` to the copied
contract file.

### sandbox-manager

RA-01 C3, enforced as an **allowlist**: the manager refuses to start with any variable other than the ones in the two
tables below, the shared `run_python` settings (`PYTHON_QUEUE_WAIT_BUDGET_S`, `PYTHON_COLLECTION_MARGIN_S`,
`PYTHON_CANCEL_GRACE_S`, `PYTHON_EXECUTION_ENABLED`) and what the runtime itself sets (`PATH`, `PWD`, `HOSTNAME`, `HOME`,
`NODE_ENV`, `NODE_VERSION`, `YARN_VERSION`, `TERM`, `container`). A database URL, a storage key, a model secret, the
job-worker's token itself, or a misspelt `SANDBOX_*` name all stop it. It mounts the runtime socket at
`SANDBOX_RUNTIME_SOCKET` and the staging volume at `SANDBOX_STAGING_DIR`, and needs no other mount.

**Token pair.** Compose ships a synthetic pair, like the Mock Simulator's: the job-worker's `SANDBOX_MANAGER_TOKEN`
(`arp-local-sandbox-manager-only-26`) and the manager's `SANDBOX_MANAGER_TOKEN_SHA256`. Rotate **both together**: set a
new token for the job-worker and its hex SHA-256 for the manager. The manager refuses the published verifier when
`DEPLOYMENT_ENV` isn't `local` or `ci`.

| Variable | Required | Notes |
|---|---|---|
| `DEPLOYMENT_ENV` | yes | `local`/`ci` allow a tagged `SANDBOX_IMAGE`. |
| `SANDBOX_MANAGER_TOKEN_SHA256` | yes | Hex SHA-256 of the job-worker's `SANDBOX_MANAGER_TOKEN`. A verifier, not a secret. The synthetic Compose value is refused outside local/ci. |
| `SANDBOX_IMAGE` | yes | The sandbox image **by digest** (`<registry>/arp-sandbox@sha256:…`, or `sha256:<image id>`), pre-pulled on the host: the manager never pulls. A tag is accepted only in local/ci and pinned to its image ID at start. |
| `SANDBOX_STAGING_VOLUME` | no | The name of the Docker volume mounted at `SANDBOX_STAGING_DIR`; sandboxes mount sub-paths of it. Unset (Compose): read from the manager's own container at start. |
| `SANDBOX_MANAGER_HOST`, `SANDBOX_MANAGER_PORT` | no | Default `127.0.0.1`, `8080`. Compose sets `0.0.0.0` on the internal network. |
| `SANDBOX_RUNTIME_SOCKET` | no | Default `/var/run/docker.sock`. |
| `SANDBOX_STAGING_DIR` | no | Default `/staging`. |
| `SANDBOX_INSTANCE` | no | Labels this manager's containers and volumes and marks its staging directories (`.owner`); it reaps only those, plus what managers that no longer exist left in its Compose project. Unset: its own container ID, kept across restarts of that container, so a restarted manager reaps what it left. Run **one manager per staging volume and engine**: two managers sharing a volume, or two given the same `SANDBOX_INSTANCE`, are unsupported (their staging counters and ownership checks are independent). |
| `SANDBOX_RESULT_TTL_S`, `SANDBOX_JANITOR_INTERVAL_S` | no | Defaults 900 and 60. Finished executions nobody deletes are destroyed after the TTL. The janitor also removes labelled leftovers, enforces missed deadlines, retries failed kills, and retries cleanups the engine hasn't confirmed. |
| `SANDBOX_STAGING_MAX_BYTES` | no | Default 12920553472 (16 × the largest execution: inputs + code + a script call's arguments + output quota + two logs; ticket 36). Staged inputs plus results kept until DELETE or the TTL; past it, new executions get 503 `staging_full` (retryable). Must hold at least one execution. |
| `SANDBOX_COLLECTION_TIMEOUT_S` | no | Unset or empty (Compose's default): a third of `PYTHON_COLLECTION_MARGIN_S`, so 20 s with the defaults (it was 60 s until ticket 28). Collecting a finished sandbox's logs and outputs is abandoned after this long: a program that ended by itself then has no result (`sandbox_lost`); one the platform killed (`timeout`, `oom`, `cancelled`) keeps that outcome, with its logs only if they were read completely. At most half of `PYTHON_COLLECTION_MARGIN_S` (refused at start, naming the values to change), because that one margin also covers the job-worker's upload (at most half of it) and its own download and commit: a longer collection could end the job after its deadline. **Trade-off:** a shorter collection keeps every job inside the tool's timeline, at the cost of failing a result that takes longer to read. Measured locally (Colima, 2 CPUs; ticket 28): 50 files of 10 MiB (500 MiB) off the output tmpfs took 1.5–2.0 s to collect and 1.3–1.5 s to download, so 20 s leaves about ten times that. On slower storage raise `PYTHON_COLLECTION_MARGIN_S` on every service (the collection timeout follows it) rather than setting this alone. |

**Limits** (D-03, decided 2026-12-02; retune them for the company cluster here, not in code). The
`PYTHON_*` ones are shared with the job-worker and tool (ticket 27), so give every process the same values.

| Variable | Default | Meaning |
|---|---|---|
| `PYTHON_DEFAULT_JOB_TIMEOUT_S` | 120 | Wall-clock limit when a call names none. The manager kills the container at the deadline (`timeout`). |
| `PYTHON_MAX_JOB_TIMEOUT_S` | 600 | Largest `timeout_s` accepted. |
| `SANDBOX_CPUS` | 2 | CPU quota (vCPUs, may be fractional). |
| `SANDBOX_CPUSET` | unset | Optional core reservation, for example `2-3` (security-boundaries §4.1). |
| `SANDBOX_MEMORY_BYTES` | 4294967296 (4 GiB) | Memory limit; swap is always 0. Must be at least scratch + output quota + shm + 256 MiB, because tmpfs pages count against it. |
| `SANDBOX_PIDS_LIMIT` | 256 | Process limit. |
| `SANDBOX_SCRATCH_BYTES` | 1073741824 (1 GiB) | One tmpfs for `/work` and `/tmp` together. |
| `SANDBOX_OUTPUT_QUOTA_BYTES` | 536870912 (512 MiB) | Size of the per-execution `/output` tmpfs, and the budget of logical bytes collection reads (a sparse file counts at its full length). Over the budget, or a failed program that left the output full, is `output_quota_exceeded`; a successful program that filled it exactly is not. |
| `SANDBOX_OUTPUT_MAX_FILES` | 50 | Every regular file counts, rejected ones too. More is `output_quota_exceeded`, and then no output is kept. |
| `SANDBOX_OUTPUT_MAX_FILE_BYTES` | 104857600 (100 MiB) | Larger files are rejected (`file_too_large`). |
| `SANDBOX_INPUT_MAX_FILES`, `SANDBOX_INPUT_MAX_BYTES` | 20, 268435456 (256 MiB) | Staged inputs per execution. |
| `SANDBOX_CODE_MAX_BYTES` | 65536 | Size of `main.py`. |
| `SANDBOX_NOFILE` | 1024 | Open-file limit (soft = hard). |
| `SANDBOX_SHM_BYTES` | 67108864 (64 MiB) | Private `/dev/shm`. |
| `SANDBOX_LOG_MAX_BYTES` | 1048576 (1 MiB) | Container log cap; the newest bytes of stdout and stderr are kept. |
| `PYTHON_MAX_CONCURRENT_PER_WORKBENCH` | 2 | Concurrent sandboxes per workbench; more get 429 `capacity_exceeded`. |
| `PYTHON_MAX_CONCURRENT_EXECUTIONS` | 4 | Concurrent sandboxes on this manager (the platform-wide maximum while there is one manager). The default is provisional: D-03 leaves the value open. |

Compose forwards every variable in this table and `SANDBOX_STAGING_MAX_BYTES`, `SANDBOX_RESULT_TTL_S`,
`SANDBOX_JANITOR_INTERVAL_S` and `SANDBOX_COLLECTION_TIMEOUT_S` with its default (`${VAR:-default}`), so a `.env` file
retunes them.

**Fixed internals** (not configuration; change them in `apps/sandbox-manager/src/manager.ts` and here):
- The keeper container that holds each output volume: 64 MiB memory, 16 PIDs, 0.25 CPU, no network, read-only.
- The output tmpfs's inode budget: 4 × `SANDBOX_OUTPUT_MAX_FILES` + 64.
- At least 256 MiB of `SANDBOX_MEMORY_BYTES` must remain after the tmpfs sizes (startup check).
- Every engine request is abandoned after 30 s (`ENGINE_TIMEOUT_MS`), except the long poll that waits for a sandbox
  to stop and the collection reads (logs, `/output` archive), which share the `SANDBOX_COLLECTION_TIMEOUT_S` deadline
  from the first request on. While a sandbox runs, its state is also read again 5 s after each completed read, so a
  long poll that never answers doesn't hold it. At the deadline the state is read first (given 2 s; no answer kills): a sandbox that exited before
  the deadline keeps its own exit code; one still running is killed and is `timeout` whatever the kill's reply (no
  outputs; a cancel sent first keeps `cancelled`), and so is one whose `start` was still unanswered at its deadline,
  or whose state read at the deadline failed (ticket 50). A stop first seen after the deadline with no such kill is
  judged by the engine's run time (`FinishedAt` − `StartedAt`, one clock): on time only if it fits in what the deadline
  allowed after `start` answered, plus 250 ms; `timeout` otherwise. The engine's timestamps are never compared with
  the manager's clock. Accepted fail-safe limits: a program that exited by itself on time, whose stop notification was
  lost, is `timeout` with no outputs if its deadline state read also failed, if `start` answered slowly (the run time
  is measured against the span after `start` answered), or if the engine's wall clock stepped forward more than
  250 ms during the run. The manager logs
  `deadline kill confirmed` with `latency_ms` (deadline to the engine confirming the stop, its monotonic clock).
- While the sandbox's `start` call is unanswered past the deadline (or a cancel), kill attempts repeat with 100 ms,
  doubling up to 500 ms, of sleep between them (each attempt may take up to 2 s) until `start` settles; then it is
  killed once more, unconditionally, under the 30 s engine timeout. Other kills (`killUntilStopped`) are sent before
  the state read that confirms them, each kill and read given 2 s. A DELETE removes anything labelled with the execution that appeared after its cleanup (a create that
  answered late); concurrent DELETEs of one execution share one removal. At start, the manager removes an *empty*
  `.tmp-<uuid>` staging directory whose owner marker is confirmed absent (a crash between `mkdir` and the marker);
  anything else with that name is left and logged. Known limit (accepted): an unrelated *empty* directory with exactly that
  name pattern is removed too, indistinguishable from a crash remnant; the staging volume belongs to the manager alone.
- The execution deadline starts before the sandbox's `start` call; the janitor enforces a deadline missed by more than
  10 s, also for an execution still being started. Kills and removals retry 8 times with exponential backoff from
  100 ms to 5 s (an attempt that doesn't settle fails), then again on every janitor pass. The concurrency slot, the
  staging charge and `terminal` wait for confirmed removal.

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
| `TRASH_RETENTION_DAYS` | no | Days a deleted file or folder stays restorable in the Trash (default 30, minimum 30: the Product Owner's policy, HC-06; less is a startup error). The API applies it when an item is deleted, fixing that item's purge time (`purge_after`); listing, restore and the job-worker's purge all read that stored time, so a change affects only later deletes and the API and job-worker can't disagree. |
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

Migrations are versioned SQL files in `apps/api/migrations` (`0001` to `0021` today).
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
   Which ingress controller: the chart was verified with ingress-nginx, which is archived (deploy guide › Ingress
   controller).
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
   and re-running AC-13 on it. The Compose runtime socket is accepted for the MVP only. Also: where CI pushes the
   sandbox image and how its digest reaches `SANDBOX_IMAGE`; a CI runner with a container engine for AC-13 (README ›
   Sandbox Manager); and the limit values for the cluster's CPU nodes.
7. **Managed services:** PostgreSQL 17 (with backups), Redis 7 and S3 (with the AbortIncompleteMultipartUpload
   lifecycle rule). How secrets are delivered (Kubernetes Secrets, Vault, …), and whether pods get S3 access by
   workload identity or by static keys.
