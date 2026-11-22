# 21: Mock Simulator and OpenAPI contract suite with service auth

**What to build:** A deterministic Python Mock Simulator implements the Simulator Service contract with mandatory service-token authentication on a restricted network, and a contract suite validates every response against the OpenAPI document (ADR-024, AC-14 mock run).

**Blocked by:** 19 Phase 3 exit

**Status:** done

- [x] Outputs are a pure function of input hashes and parameters; test parameters control duration, failure, timeout and ignoring cancel
- [x] Requests without a valid service token are rejected; only the job worker can reach the service
- [x] The contract suite validates submit (including idempotent replay and key reuse), status, cancel cases, results, artefact checksums, error categories and the version header
- [x] Platform client types are generated from the OpenAPI document

## Comments

### 2026-11-21: vendor Simulator Service facts (Product Owner) and gaps against our contract

Ticket paused on 2026-11-19 (the vendor already builds the Simulator Service). The Product Owner supplied what is known about the vendor's service (`punderfill`):

- **Architecture:** `punderfill-frontend` is the only entry point; its job table and queue live **in memory**. `punderfill-worker` runs one pod per GPU and pulls jobs from the frontend over HTTP. No database, no external queue.
- **Confirmed endpoints:** `GET /healthz`, `POST /v1/jobs`, `GET /v1/jobs/{job_id}`, `GET /v1/results/{request_key}`.
- **Flow:** upload the input CSV to S3, then `POST /v1/jobs` (202 with `job_id`), then poll the status, then `GET /v1/results/{request_key}` for a manifest, then download the files from S3.
- **Statuses:** only the terminal ones are confirmed: `succeeded`, `failed`, `cancelled`. The names for pending and running are unconfirmed.
- **Limits:** `max_wall_s` ≤ 900. Defaults are 8 workers and a queue limit of 16; when full it answers 503 with `Retry-After`.
- **Auth:** none. The frontend is a ClusterIP service over HTTP with no Ingress; a NetworkPolicy controls access, and external platforms can't reach it by default.
- **Files:** input and output go through S3 only, with no shared disk. There is no confirmed download endpoint or presigned-URL endpoint.

**Gaps against `docs/api/simulator-service.openapi.yaml` (1.0.1):**

| Ours | Vendor | Impact |
|---|---|---|
| `POST /v1/runs`, multipart with all input bytes | `POST /v1/jobs`, inputs uploaded to S3 first | The platform needs write access to the vendor's input bucket (and its key layout) |
| `Idempotency-Key` on submit | Unknown (`request_key` might be one) | Retry safety on submit |
| `POST /v1/runs/{id}/cancel` | **No confirmed cancel endpoint** | D-06 (cancelling a run asks whether to stop its simulations) and ticket 22's cancel cases depend on it |
| `GET /v1/runs/{id}/results` plus `/artifacts/{name}` with `sha256` | A manifest via `/v1/results/{request_key}`, files in S3 | Checksums in the manifest? The platform needs read access to the output bucket |
| `GET /v1/capabilities` (the parameter schema) | Doesn't exist | Ticket 34 validates presets against the simulator's parameter schema |
| `X-Simulator-Version` header | Unknown | Lineage records the simulator version |
| Service-token auth (ADR-018) | None; NetworkPolicy only | ADR-018 needs revisiting, or a token has to be added |
| Jobs survive restarts | In-memory queue: a frontend restart loses jobs | The platform must handle a job that disappears (404) |
| Non-terminal states named | Unconfirmed | The status mapping |

### 2026-11-21: decision (Product Owner): our interface stays, punderfill connects through an adapter

The platform keeps its own Simulator Service interface (our contract), and the vendor's punderfill service is connected later, at the company, through a small adapter in the job-worker. The adapter uploads inputs to S3, calls `POST /v1/jobs`, polls the job, reads the manifest, then downloads the files from S3 and verifies them. Consequences:

- **Amend ADR-005 and ADR-018.** The platform owns the interface, and external services plug in through adapters. Cancellation and service authentication become optional capabilities: punderfill has no confirmed cancel, and its auth is NetworkPolicy only.
- **Simulator capabilities.** The interface reports whether cancel is supported. If it isn't, D-06's "stop the simulations too" choice tells the user that the simulation can't be stopped and will finish. The adapter supplies the parameter schema from configuration (punderfill has no `/v1/capabilities`), computes the `sha256` checksums while downloading, and reports a job that disappears after a punderfill restart as failed ("simulation service restarted; job lost").
- **AC-14.** The identical contract suite runs against the Mock Simulator. The punderfill adapter is instead verified with tests built from recorded punderfill responses, in the company environment.
- **Plan.**
  1. Resume this ticket from the `git stash` entry ("WIP ticket 21 mock simulator…") with the adjusted contract, then do 22 and 34.
  2. Write an adapter handoff document (our interface, punderfill facts, mapping table, questions for the vendor, acceptance tests) for whoever builds the adapter at the company (Kimi K3 or an engineer).
  3. Handle punderfill responses and S3 paths only in company-approved tools.

### 2026-11-21: ADR amendment recorded

[ADR-024](../../../docs/decisions/initial-adrs.md#adr-024--platform-owned-simulator-contract-with-a-punderfill-adapter) supersedes ADR-005 and ADR-018 in part. The spec, architecture notes and OpenAPI description now distinguish the mock's contract suite and bearer-token requirement from the production adapter's verification and NetworkPolicy. The OpenAPI changes are descriptive. Regenerating the simulator client with the pinned `openapi-typescript` version produced byte-identical output. Resume this ticket from the stash.

### 2026-11-22 — implementation and verification

- Resumed the original Mock Simulator from the stash. The synthetic M1 pair and Recipe A fixtures come from ticket 35. Repeated successful runs produce identical artefact bytes. Detailed mode adds a CSV time series. Test controls exercise queueing, running, failure, timeout, cancellation and a running job that refuses cancellation.
- Contract **1.0.2** specifies the version on error and deletion responses, the authentication challenge and artefact digest, and the echoed optional platform reference. `npm run generate` regenerated the simulator client. The platform API types are byte-identical.
- `PYTHONPATH=apps/mock-simulator python -m unittest discover -s tests/simulator-contract -v` passed 11 tests on Python 3.11 and 3.12. The suite validates all 28 declared operation/status combinations, including response schemas and required headers. The GitHub Actions workflow runs AC-14 on simulator changes.
- `docker compose up --build -d --wait` passed in an isolated project. Only the job-worker and mock were attached to the internal `sim` network. The API could reach neither the mock hostname nor its container IP. The built mock ran as `1000:1000`, published no host port and received only the token verifier. A Node client inside the job-worker verified token rejection, streamed multipart submission, SHA-256 on download and successful deletion. The isolated Compose project and volumes were removed.
- Typecheck, lint and workspace tests passed (API 267 passed and 2 opt-in skips, mock 64, web 59, agent-runtime 38). Mock Playwright passed 155/155. Real-backend Playwright passed 88/88 in an isolated checkout and database after the Desktop checkout run stalled. Compose storage SIGKILL passed with all 40 versions verified.
- Three independent, read-only reviews by `gpt-6.2-astra`. Round 1 fixed cancellation/read clock consistency, monotonic progression, chunked uploads, CI coverage, RFC 3339 validation and `204` framing. Round 2 fixed expiry during replay, idle cleanup, multipart delimiter padding, chunk framing limits and zero progress for a queued cancellation. Round 3 found no blocking issues. Idle expiry under no HTTP traffic was reviewed in code. Its automatic cleanup is not independently exercised by the contract suite.
- Simulator runs and idempotency keys are in memory and are lost on restart. Ticket 22 owns platform job persistence, cancellation propagation and result commit. Production adapter verification follows ADR-024.

