# AI Research Platform

A research workbench where people chat with an AI agent that reads their files, runs Python analyses in a sandbox
and submits simulations. Each team works in its own **workbench**: files, chats, agent settings and results stay
together, and every result can be traced back to the exact inputs, code and settings that produced it.

> **Synthetic data only** until the production sandbox and company approvals are in place (RA-01).

## How it fits together

```mermaid
flowchart TB
    user(["Researcher<br/>(browser)"])

    subgraph app["Platform: Docker Compose locally, one Helm chart on Kubernetes"]
        web["Web app<br/>workbench UI: files, results, chat"]
        api["Platform API<br/>auth, files, chat, Library, lineage"]
        content["Content origin<br/>sandboxed previews (part of the API process)"]
        agent["Agent worker<br/>runs the AI agent and its tools"]
        job["Job worker<br/>simulations, Python jobs, storage"]
    end

    subgraph data["Data"]
        pg[("PostgreSQL<br/>state, transcripts, lineage")]
        redis[("Redis<br/>queues and live events")]
        s3[("S3<br/>file bytes")]
    end

    subgraph ext["Outside the platform"]
        llm["LLM gateway<br/>(LiteLLM, ticket 39)"]
        sim["Simulator<br/>Mock Simulator now; punderfill (07)"]
        sandbox["Sandbox Manager + Python sandbox<br/>no network; off in production until 06"]
    end

    user -->|HTTPS| web
    web -->|REST / SSE| api
    web -.->|previews| content
    api --> pg
    api --> redis
    api --> s3
    redis --> agent
    redis --> job
    agent -->|model calls| llm
    agent --> pg
    agent --> s3
    job --> pg
    job --> s3
    job -->|submit, poll, collect| sim
    job -->|run Python| sandbox
```

- **A researcher** works in the web app. The **Platform API** owns everything durable: who may do what, files,
  chats, the Library of skills and tools, and the lineage of every result.
- **The agent worker** runs the AI agent. When it uses a tool, it acts with the user's permissions, inside the workbench.
- **The job worker** does the slow work: it submits simulations, runs Python in the sandbox, and writes results back
  as workbench files with their lineage. It is the only service that talks to the simulator and the sandbox.
- **Outside the platform:** the services in the right-hand box are reached through their own contracts, so each can
  be replaced. The Mock Simulator stands in for punderfill until ticket 07.

Full component view and module-level dependencies: [docs/architecture/component-architecture.md](docs/architecture/component-architecture.md).

## Status at a glance

| | |
|---|---|
| **MVP (Phases 1–5)** | Done and merged, tags `phase-5` and `mvp` |
| **Phase 6: deploy on the company's Kubernetes** | Built outside the company: Helm chart (verified on kind), Ingresses and NetworkPolicies, deployment guide, outage fixes. Continues **inside the company** with the coding agent Kimi K3 |
| **Left for inside the company** | Production sandbox (06), punderfill simulator adapter (07), LLM gateway (MVP 39), SSO (04), company CI (05), and the recipe loop (13–15; ADR-026, Proposed) |
| **Can it serve users yet?** | Not yet: only local and CI installs work until SSO (04) and the LLM gateway (39) are done |

Ticket list: [.scratch/phase-6/tickets.md](.scratch/phase-6/tickets.md).

## Where to read next

| If you want to… | Read |
|---|---|
| Understand what the platform must do | [Spec v0.4](docs/specs/ai-research-platform-spec.md) (glossary, acceptance criteria AC-01–AC-20) |
| Know why it is built this way | [Decisions (ADRs)](docs/decisions/initial-adrs.md) · [Architecture](docs/architecture) |
| Change an API | [Contracts](docs/api) (OpenAPI is the source of truth; run `npm run generate` after a change) |
| Follow the rules every change keeps | [Conventions](docs/conventions.md) |
| Deploy it | [Deployment guide](docs/architecture/deploy-guide.md) · [Helm chart](deploy/helm/arp/README.md) · [Deployment reference](docs/architecture/deployment.md) |
| Continue the work inside the company | [Company agent handoff](docs/integrations/company-agent-handoff.md) (start here, Kimi K3) |
| See the plan and gates | [Implementation plan](docs/implementation-plan.md) |

## Quick start

Requires Node.js ≥ 22.14 (and Docker for the full stack).

**The whole app, with Docker:**

```sh
docker compose up --build     # web app on http://localhost:3000, signed in as `researcher`
docker compose down -v        # stop it and delete its data
```

**Only the web app, against the mock API** (fastest for UI work):

```sh
npm install
npm run dev:mock                     # mock API on :8080, mock content origin on :8081
npm run dev:web -- -H 127.0.0.1      # web app on 127.0.0.1:3000
```

**Checks before you commit:**

```sh
npm run generate      # regenerate @arp/shared-types from docs/api/*.openapi.yaml
npm run typecheck
npm test
```

**Kubernetes rehearsal on your machine:** `deploy/kind/up.sh` (about 6 minutes the first time; see the
[deployment guide › Rehearse on kind](docs/architecture/deploy-guide.md#rehearse-on-kind)).

## Repository layout

| Path | What it is |
|---|---|
| `apps/web` | Next.js user interface |
| `apps/api` | Platform API, agent-worker and job-worker; SQL migrations in `apps/api/migrations`; built-in Domain Bundles in `apps/api/domain-bundles` |
| `apps/mock-api` | Mock of the platform API for UI work, plus a mock content origin (ADR-017) |
| `apps/mock-simulator` | Deterministic Mock Simulator (Python) for development and CI; never deployed |
| `apps/sandbox-manager` | Sandbox Manager: the only holder of the container runtime socket; runs Python sandboxes |
| `apps/sandbox-image` | The `run_python` sandbox image (Python 3.13, D-04 packages) |
| `packages/agent-runtime` | The agent loop on the Pi runtime |
| `packages/shared-types` | Types generated from the OpenAPI contracts. Don't edit `src/generated` by hand |
| `deploy/helm`, `deploy/kind` | Helm chart and the local kind rehearsal |
| `tests/e2e`, `tests/simulator-contract` | Playwright E2E suites; the simulator contract suite (AC-14) |
| `docs/` | Spec, architecture, decisions, contracts, conventions |
| `.scratch/` | Tickets (one Markdown file each) and the current handoff |

**Toolchain note.** TypeScript is pinned to 5.9.3, because `openapi-typescript` 7.13 requires TypeScript 5.x. All dependency versions are pinned exactly (`.npmrc` `save-exact`).

---

## Reference

Details for running each part and each test suite. Sections are named after the feature and the ticket that built it.

- [Real API (identity and workbenches)](#real-api-identity-and-workbenches): Docker, without Docker, dev auth, tests
- [Mock Simulator contract tests (AC-14)](#mock-simulator-contract-tests-ac-14)
- [Simulations](#simulations-ticket-22)
- [Sandbox Manager and AC-13](#sandbox-manager-and-ac-13-ticket-26)
- [Python analysis, `run_python` and AC-15](#python-analysis-run_python-and-ac-15-ticket-27)
- [Models and agent configuration](#models-and-agent-configuration-ticket-13)
- [File storage](#file-storage-ticket-15) · [Lineage and chat attachments](#lineage-and-chat-attachments-ticket-18) · [Content origin, previews and download links](#content-origin-previews-and-download-links-ticket-17) · [Object storage and packing](#object-storage-and-packing-ticket-16)
- [Library API](#library-api-tickets-3031), including Domain Bundles and preset tools
- [Removing a workbench](#removing-a-workbench) · [Fonts on Linux](#fonts-on-linux)

### Real API (identity and workbenches)

The web app proxies `/api`. Routes the real API implements (`REAL_API_ROUTES` in `apps/web/lib/api-backend.ts`) go to
`PLATFORM_API_URL` when it's set; the rest go to the mock at `MOCK_API_URL`. Both are read per request, not at build time. Both backends seed the same users and
workbenches with the same IDs (`DEV_SEED` in `@arp/shared-types`). Real workbenches start with an empty file tree;
mock fixture files are separate. File metadata, bytes, preview tokens and download links always go to the same backend.
With `PLATFORM_API_URL` set, point `NEXT_PUBLIC_CONTENT_ORIGIN` at the real API's content origin (below) so the app's
CSP allows its preview frames.

**With Docker:** `docker compose up --build` runs the whole app: the web app on http://localhost:3000 (dev auth as
`researcher`), the API on `:8080` with its content origin on `:8081`, the agent-worker and job-worker, PostgreSQL,
Redis and an S3-compatible store (SeaweedFS), plus one-shot jobs for the bucket and for migrations and the seed.
`ARP_WEB_PORT`, `ARP_API_PORT` and `ARP_CONTENT_PORT` change the host ports. `docker compose down -v` removes it and
its data. Images, environment variables and Kubernetes notes: [docs/architecture/deployment.md](docs/architecture/deployment.md).
`apps/api/scripts/compose-topology-check.sh` is the AC-12 topology check on a running stack (ticket 29): health,
networks per security-boundaries §3, the runtime socket, 127.0.0.1 ports, which service reaches which, and the
start-up refusals. It starts its own project (ports 18290–18292) and removes it, or checks a running one named by
`ARP_TOPOLOGY_PROJECT` and leaves it up.
To work on the web app against the Compose API instead, stop the `web` service, run the mock on another port and
point `next dev` at both:

```sh
docker compose stop web
MOCK_API_PORT=8090 MOCK_CONTENT_PORT=8092 CONTENT_ORIGIN=http://localhost:8092 npm run dev:mock   # 8081 is the API's content origin
MOCK_API_URL=http://localhost:8090 PLATFORM_API_URL=http://localhost:8080 NEXT_PUBLIC_CONTENT_ORIGIN=http://localhost:8081 npm run dev:web -- -H 127.0.0.1
```

Dev auth and the mock act as the default user for any request without an identity header, so keep every
listener loopback-only. The mock has no host option and listens on all interfaces; run it only on a trusted machine
or behind a firewall.

**Without Docker** (needs the PostgreSQL 17 server binaries, for example `brew install postgresql@17`; set `PG_BIN` if they aren't found):

```sh
npm run db:local -w @arp/api -- start             # throwaway server on :55432, prints DATABASE_URL
export DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp DEPLOYMENT_ENV=local
npm run db:migrate -w @arp/api && npm run db:seed -w @arp/api
AUTH_MODE=dev DEV_AUTH_DEFAULT_USER=researcher npm run dev:api   # API on :8080
npm run job-worker -w @arp/api                    # optional: packs staged files (same DATABASE_URL and storage env)
# then the mock and web commands above
npm run db:local -w @arp/api -- stop
```

**Dev auth** is local and CI only: the API refuses to start with `AUTH_MODE=dev` unless `DEPLOYMENT_ENV` is `local`
or `ci` (AR-13.2). A request names its user in the `x-dev-user` header (unknown users are created on first use);
without it, the user is `DEV_AUTH_DEFAULT_USER`.

**Tests.** `npm test` runs the API's HTTP-seam tests against real PostgreSQL: a throwaway server from the local
binaries, or the server at `TEST_DATABASE_URL` (a URL without a database name). Each run creates and drops its own
database. `npm run test:e2e` runs the E2E suite on the mock alone; `E2E_DATABASE_URL=<url> npm run test:e2e:real`
runs the switcher tests against the real API (that database is wiped and re-seeded).

### Mock Simulator contract tests (AC-14)

Compose starts the deterministic Python Mock Simulator on its internal `sim` network with the job-worker.
The simulator publishes no host port. `GET /v1/health` needs no token. Every other operation requires the
job-worker bearer token. Compose has a synthetic local token and its SHA-256 verifier. To override them, set
`SIMULATOR_TOKEN` and its matching hex SHA-256 in `SIMULATOR_TOKEN_SHA256`. The server receives the verifier.

Run the HTTP contract suite from the repository root with Python 3.11 or newer:

```sh
python3 -m venv apps/mock-simulator/.venv
apps/mock-simulator/.venv/bin/python -m pip install -r tests/simulator-contract/requirements.txt
PYTHONPATH=apps/mock-simulator apps/mock-simulator/.venv/bin/python -m unittest discover -s tests/simulator-contract -v
```

The suite starts its own loopback mock and checks every declared response status against
[`simulator-service.openapi.yaml`](docs/api/simulator-service.openapi.yaml). Regenerate TypeScript client types
with `npm run generate` after changing that contract. The mock returns synthetic fixtures and keeps runs in
memory until deletion, expiry, or restart.

### Simulations (ticket 22)

The agent's `run_simulation`, `get_simulation_status` and `get_simulation_results` tools, and the `simulations` and
`jobs` routes, record simulation jobs in PostgreSQL. The **job-worker** is the only simulator client: give it
`SIMULATOR_URL`, `SIMULATOR_TOKEN` and `REDIS_URL` (Compose does). It reports the simulator's capabilities first;
until then submissions answer `simulator_unavailable`. Outputs land in `/simulations/<simulation id>/` as workbench
files, traced to the simulation run, its pinned inputs, the tool execution, the agent run and its snapshot.
Cancelling an agent run keeps its simulations running unless the request says `{"cancel_simulations": true}` (D-06).

The API tests in `simulations.test.ts` and `simulation-job-worker-process.test.ts` start the Python mock on loopback:
they use `MOCK_SIMULATOR_PYTHON`, else `apps/mock-simulator/.venv/bin/python` (created as above), else `python3`,
which needs the packages in `tests/simulator-contract/requirements.txt`.

### Sandbox Manager and AC-13 (ticket 26)

`run_python` code runs in throwaway containers started by the **Sandbox Manager** (`apps/sandbox-manager`), the only
service that holds the container runtime socket (ADR-016, accepted under RA-01 for local development and CI with
synthetic data only). Compose builds the sandbox image (`apps/sandbox-image`, Python 3.13 with the D-04 packages)
and starts the manager on the internal `sandbox-control` network, which only the job-worker joins. The control API
is `docs/api/sandbox-manager.openapi.yaml`; the mount and quota mechanism (spike S-3) is in
[security-boundaries §4.2](docs/architecture/security-boundaries.md#42-trusted-staging-and-collection-no-sandbox-network);
limits and variables are in [deployment.md](docs/architecture/deployment.md#sandbox-manager).

```sh
npm test -w @arp/sandbox-manager    # unit tests, Compose topology, and AC-13 against a real container engine
```

Compose's manager token pair is synthetic (like the Mock Simulator's): override `SANDBOX_MANAGER_TOKEN` and
`SANDBOX_MANAGER_TOKEN_SHA256` together. The manager refuses the default verifier outside `DEPLOYMENT_ENV` local/ci,
and every limit can be retuned from `.env` (Compose forwards them with their defaults).

The suite builds `arp-sandbox:ac13` and `arp-sandbox-manager:ac13` (the first build downloads the Python wheels and
takes a few minutes; later runs reuse the layers), then runs the manager exactly as `compose.yaml` configures it,
with a test-only staging volume, instance label and smaller memory, scratch and output limits. It removes every
container, volume and network it creates. Without a container engine the container suites are **skipped** with the
reason printed; set `SANDBOX_TESTS_REQUIRED=1` to make that a failure. To test prebuilt images, set
`SANDBOX_TEST_IMAGE` and `SANDBOX_MANAGER_TEST_IMAGE`.

**What CI needs** (R-22; the `Sandbox security` GitHub workflow does this): Docker Engine ≥ 26 (API 1.45, volume
sub-path mounts) with Compose v2 and cgroup v2; the runner's user can use `/var/run/docker.sock`; about 3 GB of disk
for the images; and access to the base images and Python wheels, or mirrors through `BASE_IMAGE`, `PIP_INDEX_URL`
and `NPM_REGISTRY`. A runner with less than about 2 GiB free memory can't run the memory fixtures. Run
`npm test -w @arp/sandbox-manager` with `SANDBOX_TESTS_REQUIRED=1`.

### Python analysis, `run_python` and AC-15 (ticket 27)

The agent's `run_python` tool records a `python_execution` job and waits for it; the job-worker runs it through the
Sandbox Manager and commits the outputs, the execution log and their lineage in one transaction (ADR-015). Give the
job-worker `SANDBOX_MANAGER_URL` and `SANDBOX_MANAGER_TOKEN` (Compose does) and every process the same `PYTHON_*`
values ([deployment.md](docs/architecture/deployment.md#job-worker)).

```sh
npx vitest run test/python.test.ts test/python-sandbox.test.ts   # in apps/api: fake manager, then the real one (AC-15)
E2E_DATABASE_URL=... E2E_REDIS_URL=... npm run test:e2e:real -- tests/e2e/python-real.spec.ts   # AC-15 previews
```

`python-sandbox.test.ts` and `python-real.spec.ts` start a real Sandbox Manager with ticket 26's harness (same images,
reduced limits; the real E2E's job-worker runs through `apps/api/scripts/e2e-job-worker.ts`, which removes the manager
when Playwright stops it). Without a container engine they skip with the reason; `SANDBOX_TESTS_REQUIRED=1` makes
that a failure.

### Models and agent configuration (ticket 13)

Every run uses its workbench's saved **agent configuration snapshot** (model, tools, skills, parameters). The dev seed
gives each seeded workbench the scripted development model, so chat works without any external provider. A workbench
without a snapshot can't start runs (`config_invalid`).

- **Register a model** (Platform Admin only; the dev seed has the `platform-admin` user): `POST /api/v1/catalog/models`
  with a complete pi-ai `Model` as `pi_model` and a **secret reference**, never the key: `env:MODEL_SECRET_<NAME>`
  (read by the agent-worker from its environment, per request; only `MODEL_SECRET_*` names are accepted) or `none`
  for a keyless internal gateway (not allowed for Anthropic). Supported `pi_model.api` values: `openai-completions`
  (also OpenAI-compatible internal gateways), `openai-responses`, `anthropic-messages`, `google-generative-ai`.
- **Select it for a workbench** (owner only): `PUT /api/v1/workbenches/{id}/agent-config` with
  `If-Match: "<current version>"` (`"0"` before the first save). Each save is a new immutable version.
- **Endpoint policy:** outside `local` and `ci`, both the API and the agent-worker require `MODEL_ENDPOINT_ALLOWLIST`
  (comma-separated origins of the approved internal endpoints). Other endpoints are rejected on registration, on save
  and when a run resolves; a run never falls back to another model. The scripted development model only runs in local
  and ci.
- **Live test with Google (development only):** start the worker with `MODEL_SECRET_GOOGLE` set, register
  `google-generative-ai` with `secret_ref: "env:MODEL_SECRET_GOOGLE"`. An opt-in test drives Gemma 4 through the whole path:
  `ARP_LIVE_GOOGLE=1 GOOGLE_API_KEY=… npm test -w @arp/api -- live-google`. Provider requests that fail before any
  output (Gemma 4 returns HTTP 500 on roughly 40% of first attempts) are retried up to 3 times; agent runs never are.

### File storage (ticket 15)

Owners and editors can upload, edit, rename, move, copy, delete and restore file versions. Viewers can read and
download. Versions and staged bytes commit atomically in PostgreSQL; a successful response means the bytes are durable.
Reads verify SHA-256. File IDs survive rename/move, and soft deletion retains historical versions for members.
Concurrent writes allocate consecutive versions under a file row lock; stale UI saves return `version_conflict`.

The Library publishes `list_files`, `read_file`, `write_file` and `search_files` (1.0.0). Enable them explicitly in a saved
snapshot. Each invocation rechecks permissions and stays inside its run's workbench, including when the caller belongs
to other workbenches. Tool inputs and outputs use logical paths and IDs. UTF-8 `write_file` is limited to 1 MiB;
uploads and UI saves to 50 MiB.
Owners share files and folders read-only through `POST /api/v1/resource-grants` (ticket 25); a grantee reads them on
every path and its agent reads them by `file_id` (see `docs/conventions.md` › Grants). There is no sharing UI yet.

### Lineage and chat attachments (ticket 18)

Every agent run records lineage (insert-only `lineage_edges`, effect → cause): `configured_by` its configuration
snapshot, `used` for each version it reads with `read_file` and each attachment, `executed_in` for its tool
executions; an agent-written version is `generated_by` the run and `derived_from` every version the run used before
the write. Copies and restores record `copied_from` / `restored_from`. Edges reference immutable version IDs, so
renaming, moving, deleting or packing an input never changes a trace. `GET /api/v1/lineage/files/{versionId}` and
`/lineage/agent-runs/{runId}` (`depth` 1–10, default 3) return the graph; nodes in workbenches the caller can't read are
redacted references (`rdx_…`, HMAC with `LINEAGE_REDACTION_KEY`, required outside local/ci; a development default is
used in local/ci) and are never expanded. Chat sessions are private, so runs and tool executions are visible only to
the run's user; colleagues see them as redacted references. Graphs stop at 500 nodes (`truncated: true`), keeping the
configuration snapshot and other causes first.

Chat attachments: upload the file into the workbench, then send `file_refs: [{ version_id }]` with the message. The
versions must belong to the session's workbench. The user transcript entry pins them as `message.attachments` (for the
UI, ticket 43) and adds a text block with logical paths and IDs that the agent can pass to `read_file`.

### Content origin, previews and download links (ticket 17)

The API process runs a second listener, the **content origin**, which serves only `GET /p/{token}`. HTML, SVG, PNG
and JPEG previews come from it with a script-free CSP sandbox (`frame-ancestors` = the app origin), `nosniff` and
`no-referrer`; images are served only after a magic-byte check. It never reads cookies: the 5-minute preview token is
the only credential, and every fetch re-authorises the token's user. All API-origin bytes stay attachments (active
types as `application/octet-stream`). `POST …/download-link` returns a root-relative, single-use link bound to the
user and version, re-authorised at redemption. Only token hashes are stored; the job-worker purges expired ones.

| Variable | Default | Meaning |
|---|---|---|
| `CONTENT_PORT` | 8081 | Content listener port (must differ from `API_PORT`) |
| `CONTENT_ORIGIN` | `http://localhost:<CONTENT_PORT>` | Public origin used in preview URLs; in production a separate registrable domain |
| `APP_ORIGIN` | `http://localhost:3000` | Origin allowed to frame previews; must differ from `CONTENT_ORIGIN` |

In the local preview the mock already uses 8081, so start the real API with `CONTENT_PORT=8091` and the web app with
`NEXT_PUBLIC_CONTENT_ORIGIN=http://localhost:8091`. Compose publishes it on `ARP_CONTENT_PORT` (default 8081).

### Object storage and packing (ticket 16)

Small versions (below `STORAGE_MIN_OBJECT_BYTES + STORAGE_OBJECT_MARGIN_BYTES`, default 256 KiB + 32 KiB) commit with
their bytes staged in PostgreSQL and are readable at once. The **job-worker** packs each workbench's staged versions,
oldest first, into one S3 object of at least that size (never mixing workbenches), reads it back, verifies it, flips
the versions to packed in one transaction and then deletes the staged bytes. Larger versions are uploaded and verified
as standalone objects before their metadata commits: uploads stream to S3 while they are hashed (multipart, 8 MiB
parts) and are verified by a streamed read, so a 50 MiB upload never sits in memory whole (ticket 47). Every read
verifies SHA-256; packed reads are ranged GETs. `read_file` and `Range` downloads fetch only the bytes asked for, after
the whole version has been verified by a streamed hash (once per agent run for `read_file`). A process killed mid-upload
can leave an incomplete multipart upload, which is not an object and is invisible to orphan GC: give the production
bucket a lifecycle rule that aborts incomplete multipart uploads (for example after one day).

| Variable | Default | Meaning |
|---|---|---|
| `STORAGE_BACKEND` | `filesystem` | `s3`, or `filesystem` (a directory standing in for S3; only with `DEPLOYMENT_ENV` local/ci) |
| `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | —, `us-east-1`, AWS, `false` | S3 target; credentials come from the AWS default chain (`AWS_ACCESS_KEY_ID`… or the platform's role) |
| `STORAGE_FS_ROOT` | `<tmp>/arp-object-store` | Filesystem store directory |
| `STORAGE_MIN_OBJECT_BYTES`, `STORAGE_OBJECT_MARGIN_BYTES` | 262144, 32768 | Minimum object size and safety margin; also the standalone threshold |
| `STORAGE_PACK_MAX_BYTES` | 64 MiB | Largest pack |
| `STORAGE_STAGING_MAX_BYTES`, `STORAGE_STAGING_WORKBENCH_MAX_BYTES` | 2 GiB, 256 MiB | Staging capacity; beyond it small writes get retryable 503 `staging_capacity_exceeded` |
| `STORAGE_RETENTION_SLA_SECONDS` | 86400 | Staged age that raises the `retention_sla_breached` alert (the fallback, F-05, is still open) |
| `STORAGE_ORPHAN_GRACE_SECONDS` | 3600 | Age at which an uncommitted upload is an orphan for GC, and a small write's staging reservation is released as stale |
| `TRASH_RETENTION_DAYS` | 30 | Days a deleted file or folder stays in the Trash, restorable, before the job-worker purges it with all its versions and stored bytes (HC-06; 24-hour days on the database's clock). At least 30 (the Product Owner's policy; startup refuses less). Fixed into each item's deadline when it is deleted, so changing it affects only later deletes |
| `STORAGE_PACK_INTERVAL_MS` | 10000 | job-worker pass interval |

Set the **same storage values for the API, agent-worker and job-worker**. Every job-worker pass logs a JSON
`storage metrics` line (backlog versions/bytes, oldest staged age, staging utilisation, orphans, damaged staged
versions, reserved staging bytes, staging counter mismatches); alerts (`staging_capacity_high` at 80 %,
`retention_sla_breached`, `orphaned_objects`, `staged_bytes_damaged`, `staging_counters_mismatch`) are logged at
`warn`. Staging limits are checked against running counters (migration 0013); a pass that finds a counter differing
from the rows it counts alerts, then recomputes it (`staging_counters_repaired`), and releases staging reservations
left by crashed writers once they are older than the orphan grace period. Only workbenches whose staged backlog can fill a pack are tried, and
each pass re-verifies 32 staged versions (rolling), so damaged staged bytes are found even when no pack is due. Development
defaults are documented here because the spec leaves them open; production values need storage-policy approval.

**Tests.** `TEST_S3_ENDPOINT=http://127.0.0.1:58333 AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… npm test -w @arp/api`
runs the API suite against S3 (a fresh bucket per run), for example a SeaweedFS container:
`docker run -d -p 127.0.0.1:58333:8333 chrislusf/seaweedfs:3.97 server -s3 -dir=/data -volume.max=200`. Without it,
objects go to a throwaway directory. `apps/api/scripts/compose-storage-sigkill.sh` is the Compose-level AC-07 test:
it SIGKILLs the job-worker container mid-pack and verifies every committed version after a restart.
`apps/api/scripts/compose-python-sigkill.sh` is the Compose-level AC-16 test (ticket 28): during a `run_python`
analysis in the real sandbox it SIGKILLs the agent-worker (b), the job-worker (c) and the sandbox-manager (d), and checks
`worker_lost`/`sandbox_lost`, the cancelled job, the repaired transcript, sandbox cleanup and the next message (about
3 minutes; its own Compose project and ports 18190–18192).

### Library API (tickets 30–31)

Library skills and prompts are immutable versions in platform scope (admin-authored) or one workbench's scope
(owner/editor-authored). A viewer can read its workbench's Library but cannot author or withdraw content.

- `GET/POST /api/v1/workbenches/{id}/library/items`: list platform plus local versions, or create a local skill/prompt/bundle/preset.
  A skill supplies `kind: "skill"`, `name`, `description`, `version`, `body_md`, optional `text_resources` and
  `allowed_tools`. A prompt supplies `kind: "prompt"`, `prompt_kind: "system" | "message"`, `name`, `description`,
  `version`, `body` and optional `variables` (named `{{variables}}` in message templates).
- Platform Admins create platform items with `POST /api/v1/library/items`. Legacy catalogue skill uploads stay supported.
- `GET/POST /api/v1/library/items/{itemId}/versions` reads history or creates a new immutable version;
  `GET .../versions/{version}` reads that exact version, including withdrawn content for history.
- `POST /api/v1/workbenches/{id}/library/items/{itemId}/fork` with `{ "version": "1.0.0" }` copies a visible version
  into a new local identity at version 1.0.0 and records `forked_from`. Cross-workbench copying is refused.
- `POST /api/v1/library/items/{itemId}/versions/{version}/withdraw` withdraws a skill/prompt version. New runs using
  it fail with `config_invalid`; old snapshots and transcripts stay readable.

An owner enables prompt versions by adding `prompts: [{ prompt_id, version }]` to a normal snapshot save. New saves
use `agent-config-snapshot/2`; schema 1 remains readable. Rendering order is base → skills → Library system prompts
→ workbench instructions. Message templates are returned by the API and never rendered into the system prompt.
Open **Library** from the workbench header to browse scope, versions and enabled items. Owners can review a bundle's
changes, add them to an unsaved draft, toggle items, then **Save configuration**. Saved bundle provenance shows
customisation and available updates; updates require an explicit review and save. A stale save requires reloading.
Owners and editors can create, version and fork skills, prompts and preset tools; viewers have read-only access.
In chat, **Insert prompt** offers approved message templates enabled in the saved configuration, asks for their
variables and appends the filled text to the message draft. Settings continues to preserve prompt and bundle references.
Settings contains model, instructions and response preferences; item enablement lives in Library. Its **Manage in
Library** action opens that view after settings changes have been saved. Library includes search and section shortcuts.
The Library uses the real API; its browser fault/permission tests use route fixtures in the mock suite.

#### Domain Bundles, built-in bundles and preset tools

Domain Bundles use the same authoring/version/history routes with `kind: "bundle"`, `domain`, `name`, `description`,
`version` and `manifest: { skills: [], tools: [], prompts: [], parameters?, limits? }`. Every reference must be
approved and visible to the bundle scope; platform bundles cannot reference local or restricted platform items.
Manifests contain no model or nested bundles.

**Built-in bundles (ticket 34).** `apps/api/domain-bundles/<name>/bundle.json` (plus Markdown bodies) defines each
platform-scope bundle and its skills, prompts and presets as data. The job-worker seeds them once the simulator has
reported its parameter schema (log `domain bundles seeded`); re-seeding an unchanged version does nothing, and changed
content at an existing version fails the seed, so give every change a new version. The `underfill` bundle (0.1.0) is
**placeholder content** until ticket 35: a workflow skill, a `system` prompt drafted for review, three `message`
templates, the file and simulation status/results tools, and two presets over `run_simulation`:
`underfill_quick_preview` (`detail: summary`) and `underfill_detailed_run` (`detail: detailed`), from the Mock
Simulator's parameter schema. `domain-boundary.test.ts` fails if a bundle identifier appears in platform code.

An owner calls `POST /api/v1/workbenches/{id}/library/items/{itemId}/apply` with `{ version, draft? }`.
It merges into the supplied unsaved draft or the current snapshot and returns `{ draft, base_etag }`; it saves nothing.
Before the first snapshot, supply a draft with a model. Matching item identities are replaced at the requested
version, distinct identities are retained, and bundle defaults override matching parameters/limits. Tool-name
collisions and normal snapshot validation failures return `config_invalid`. Save the returned draft with normal
`PUT .../agent-config` and `If-Match: <base_etag>`. Sequential applications retain both bundle references.

The server computes each saved `bundles: [{ bundle_id, version, customised }]`: removing/re-versioning a manifest
item means `true`; additions and parameter changes alone do not. Publishing a newer version never changes a saved
snapshot or run. `GET .../agent-config/bundle-updates` reports the highest approved numeric semver and whether an
update is available. Applying that version is explicit. Withdrawing a bundle blocks future apply/save, while
existing runs continue using copied item references (individual item withdrawal still blocks new runs).

Preset tools use those Library routes with `kind: "tool"`, `tool_kind: "preset"`, `name`, `description`, `version`,
`base_tool: { tool_id, version }`, `fixed_arguments`, and `input_schema`. Owners/editors author local presets;
Platform Admins register platform presets. The base must be an approved builtin, never another preset or script.
A preset over `run_simulation` that fixes `parameters` is checked against the simulator's parameter schema (as the
job-worker last read it from `GET /v1/capabilities`) when it is registered; before a job-worker has reported one,
it is refused with `config_invalid`. A preset inherits its base's permission, replay policy, timeout and output schema.

The input schema is a closed object excluding fixed properties and retaining all unfixed required fields.
Supported narrowing uses recursive objects/arrays, matching types, tighter bounds, enum/const restrictions,
and unchanged pattern/uniqueItems constraints; unsupported keywords are rejected conservatively. Calls reject
unknown properties and fixed-argument overrides. The dispatcher merges fixed values last, validates the base
input, and checks the base permission at invocation. An owner enables the preset ID/version through the normal
snapshot save; the base need not be enabled separately. Execution lineage records the preset ID/version and
merged input. Duplicate exposed names, builtin shadowing, and withdrawn bases return `config_invalid`.
The Phase 2 handler allowlist contains `mock_lookup` and the preset dispatcher; the eight production builtins
and script dispatcher arrive with their implementation phases.

D-09 limits are deployment settings. Set the **same values for API, agent-worker and job-worker** (it registers the
built-in bundles; ticket 34), then restart all three:

| Environment setting | Default |
|---|---:|
| `LIBRARY_PROMPT_MAX_BYTES` | 8192 |
| `LIBRARY_SYSTEM_MAX_BYTES` | 98304 |
| `LIBRARY_MAX_TOOLS` | 32 |
| `LIBRARY_MAX_WORKBENCH_ITEMS` | 100 |

All values must be positive safe integers. Total system bytes include base text, all skills/resources, enabled
system prompts, workbench instructions and wrappers. Each rendered skill still has the D-07 32 KiB cap. Local
item quota counts identities across Library kinds, including withdrawn items; new versions and platform references
do not add identities. Raising limits needs no code change; lowering requires a compatibility plan for existing configurations.

Snapshot save and run admission reserve at least half of the selected model context for conversation/tool results:
fixed system/tool definitions plus output reserve must fit within the other half. Current models have no configured
token counter, so fixed-input estimates conservatively use UTF-8 bytes as tokens; this may reject content that a
provider could fit. This estimate is not an exact cross-provider guarantee. Expanded messages and later conversation
remain subject to admission/runtime `context_exceeded`; content is never truncated or compacted automatically.

### Removing a workbench

An owner can choose **Delete current workbench…** in the workbench switcher and confirm its exact name.
Editors and viewers cannot delete it. Queued or running agent runs must finish or be cancelled first.
Removal is a soft delete: the workbench leaves listings and normal access checks reject it, while database
records and lineage are retained. There is no workbench restore or permanent-purge action. If no accessible
workbench remains, the home screen offers **Create workbench**. Apply migration `0007` before updating the API.
The real metadata/chat backend and the development mock file service remain separate stores; deletion is not
synchronized between them. The mixed preview is not the production storage implementation.

### Fonts on Linux

Typography uses local system sans/monospace stacks, with explicit Linux CJK (Noto Sans CJK TC, Noto Sans TC,
WenQuanYi) and monospace (DejaVu, Liberation, Noto) fallbacks. No external font service or build-time font
download is required. Fonts render on the **browser's machine**, so deploying the server on Linux does not
change a Mac/Windows user's installed fonts. Managed Linux browser images should include CJK-capable fonts;
otherwise Chinese glyph coverage depends on the available generic fallback. Validate English/繁體中文 labels,
scientific symbols, CSV cells, code and 200% zoom on the actual client image. Identical cross-OS letterforms
would require a separate decision to ship licensed font assets; the current stack does not bundle them.
