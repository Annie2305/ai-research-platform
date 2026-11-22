# punderfill adapter handoff

| | |
|---|---|
| **Status** | Handoff for the company build (ADR-024). Written 2026-11-22, after the Phase 4 exit. |
| **Audience** | Whoever builds the production simulator adapter inside the company: a company engineer or an agent. No earlier context is assumed. |
| **Decision** | [ADR-024](../decisions/initial-adrs.md#adr-024--platform-owned-simulator-contract-with-a-punderfill-adapter); Product Owner decision of 2026-11-21 in [ticket 21](../../.scratch/mvp/issues/21-mock-simulator-contract.md) |
| **Related** | [Simulator Service OpenAPI](../api/simulator-service.openapi.yaml) (1.0.2), spec AR-12 and AC-14, [component-architecture §4.4](../architecture/component-architecture.md), [security-boundaries §6](../architecture/security-boundaries.md), [deployment](../architecture/deployment.md), `docs/conventions.md` › Simulations and › Built-in Domain Bundles |

File and line references (`file:line`) point at commit `de24e31` on `feat/phase-4-simulation`; re-check them if the code has moved. Short names: `simulator.ts`, `worker.ts` and `simulations.ts` are in `apps/api/src/simulation/`; `main.ts` is `apps/api/src/job-worker/main.ts`; `seed.ts` and `presets.ts` are in `apps/api/src/library/`; `files/files.ts` is under `apps/api/src/`; `simulations.test.ts` is in `apps/api/test/`; `openapi.yaml` is `docs/api/simulator-service.openapi.yaml`.

**Confidentiality.** This document holds no real bucket names, S3 paths, hostnames or recorded responses, and the adapter's tests in this repository must not either. Handle those only in company-approved tools (ADR-024). Placeholders: `<punderfill-url>`, `<input-bucket>`, `<input-prefix>`, `<output-bucket>`.

## 1. Purpose and scope

The platform runs simulations as asynchronous jobs. The **job-worker** is the only process that talks to a simulator (AR-12, ADR-024). It does so only through the TypeScript `Simulator` interface in `apps/api/src/simulation/simulator.ts:39-51`. Today one implementation exists: `HttpSimulatorClient` (`simulator.ts:80-193`), which speaks the platform-owned Simulator Service contract to the Python Mock Simulator.

The **punderfill adapter** is a second implementation of the same interface. It translates the vendor's HTTP and S3 protocol into what the job-worker expects. It lives next to the client in `apps/api/src/simulation/` and is constructed by `apps/api/src/job-worker/main.ts` in place of `HttpSimulatorClient`. Nothing else in the platform changes (except the platform changes this document calls out as needed): job state, retries, deadlines, output commit, lineage and events stay in `worker.ts` (`SimulationWorker`).

What the adapter does (ADR-024 › Production adapter):

1. Uploads the pinned input bytes it is given to the vendor's S3 input location.
2. Submits the job (`POST /v1/jobs`).
3. Polls the job status (`GET /v1/jobs/{job_id}`).
4. Reads the results manifest (`GET /v1/results/{request_key}`).
5. Downloads the outputs from S3, computing SHA-256 while downloading.
6. Supplies the parameter schema (and the rest of the capabilities) from configuration.
7. Reports a job lost after a punderfill frontend restart so the worker fails it with "simulation service restarted; job lost".
8. Reports cancellation as unsupported until the vendor confirms an endpoint.

What it must not do:

- **Give the vendor platform credentials.** No platform database, Redis, object-store or model credentials go to punderfill (I-7, AR-12.6). The adapter's own S3 credentials are for the vendor's buckets only.
- **Give the vendor access to platform data stores.** Inputs are pushed and outputs are pulled (AR-12.6). punderfill never reads the platform's object store or database (AR-12.4).
- **Be called from anywhere except the job-worker.** The API and agent-worker never reach a simulator. They validate against the `simulator_capabilities` row the job-worker writes (`simulations.ts:105-111`, `simulations.ts:143-149`).
- **Contain domain code.** No underfill identifiers or physics in platform code (v0.2 dev rule 5). `apps/api/test/domain-boundary.test.ts` fails if any identifier from `apps/api/domain-bundles/` (the `underfill` domain and bundle ID, skill, prompt and tool IDs) appears in `apps/api/src`. `punderfill` is allowed. Input names, media types and parameter schemas come from configuration, not code.
- **Commit outputs or write lineage.** The worker does that (`worker.ts:341-392`).

**Lint boundary for the vendor-bucket client (AP-04).** `eslint.config.mjs:10-12` and `:36` ban `@aws-sdk/*` imports in `apps/api/src/simulation/` and the rest of the platform code (the overrides at `:55-56` exempt `apps/api/src/storage/**`, `apps/api/test/**` and `packages/agent-runtime/**`), and inline `eslint-disable` comments are ignored (`:34`). So the adapter can't import the S3 SDK from `apps/api/src/simulation/`, and it must not use the platform's `Storage`/`Files` classes for the vendor's buckets either (they are the platform's object store). This needs a narrow boundary change, decided with the Product Owner: for example one file, `apps/api/src/simulation/punderfill/vendor-s3.ts`, added to the S3 allow-list in `eslint.config.mjs`, which takes its endpoint, bucket and credentials only from the adapter's own settings and never imports from `apps/api/src/storage/`. Keep the physical-table ban in force for it.

### Switching between the mock client and the adapter

**Run one backend at a time, and drain before switching.** Jobs are not bound to a backend. The claim query takes any active simulation job (`worker.ts:137-142`), and `simulator_run_id` doesn't say which backend issued it. So a job-worker on the adapter would poll a mock run ID, get a 404 and mark a healthy job `job_lost` (`worker.ts:203`); a queued job admitted under one backend's capabilities would run on the other. Before switching (mock → adapter, or between punderfill configurations that change the run handle, the S3 locations or the schema), stop new simulation submissions, wait until `SELECT count(*) FROM jobs WHERE type = 'simulation' AND status IN ('queued','running')` is 0, then switch every job-worker together. Reopen submissions only after the new job-worker has logged a successful capabilities read from the new backend: the API admits jobs against the shared `default` capabilities row (`simulations.ts:143`), which survives the drain, and a failed first refresh falls back to that old row (`worker.ts:115`). The alternative is **backend affinity**: record the backend on each job at submission and claim only matching jobs. That is a platform change (a migration and a claim-query change) that does not exist today.

**Today** (`apps/api/src/job-worker/main.ts`):

- `SIMULATOR_URL` and `SIMULATOR_TOKEN` are the only simulator settings (`main.ts:32-35`). The token is required whenever the URL is set (`main.ts:34`), and the URL must be http(s) (`main.ts:35`).
- `SIMULATION_POLL_INTERVAL_MS` (default 1000, ≥ 100) and `SIMULATION_TIMEOUT_S` (default 3600) are read at `main.ts:43-44`.
- When `SIMULATOR_URL` is set, `main.ts:79` always constructs `new HttpSimulatorClient({ baseUrl, token })`. There is no backend selector.
- Without `SIMULATOR_URL`, simulation jobs stay queued and the built-in Domain Bundles are not seeded (`main.ts:93`).
- `apps/api/src/config.ts` has no simulator settings; they are all in `job-worker/main.ts`.
- Other `SimulationWorkerOptions` (`worker.ts:39-64`: lease, deadline grace, transient-failure bound, backoff, output limits) are not exposed as env vars; they use their defaults.

**What the adapter needs to add** (names are proposals; none of these exist yet):

- A backend selector, for example `SIMULATOR_KIND=http|punderfill` (default `http`, so Compose and CI keep the mock; not `SIMULATOR_BACKEND`, which is already the capabilities row key constant at `simulations.ts:26`).
- For `punderfill`: the frontend URL, the S3 input and output locations, how the job-worker gets S3 access (workload identity or static keys; deployment.md open question 7), and the capabilities configuration (section 7).
- A change to the check at `main.ts:34`: punderfill has no token, so `SIMULATOR_TOKEN` must not be required for that backend.
- Validation of the new settings at start-up with `ConfigError` (exit 78), like the existing ones.

## 2. Our interface

Source: `apps/api/src/simulation/simulator.ts`. Types come from the generated contract (`SimulatorComponents["schemas"]`, `simulator.ts:20-25`), so `SimulatorCapabilities`, `SimulatorRun`, `SimulatorResultManifest` and `SimulatorErrorBody` are the `Capabilities`, `Run`, `ResultManifest` and `Error` schemas of `docs/api/simulator-service.openapi.yaml`. The adapter returns the same shapes; it does not have to speak that HTTP API.

```ts
export interface SimulatorInput { name: string; sha256: string; size: number; media_type: string; bytes: Buffer }
export interface SubmitRequest {
  idempotencyKey: string;
  inputs: SimulatorInput[];
  parameters: Record<string, unknown>;
  timeoutS?: number;
  platformRef?: { job_id?: string; request_id?: string };
}
export type CancelOutcome = "accepted" | "not_cancellable" | "terminal";

export interface Simulator {
  capabilities(): Promise<SimulatorCapabilities>;
  submit(request: SubmitRequest): Promise<SimulatorRun>;
  status(runId: string): Promise<SimulatorRun>;
  cancel(runId: string): Promise<CancelOutcome>;
  results(runId: string): Promise<SimulatorResultManifest>;
  artifact(runId: string, artifact: { name: string; sha256: string; size: number }): Promise<Buffer>;
  release(runId: string): Promise<void>;
}
```

(`simulator.ts:27-51`.)

### Errors

Every failure the adapter reports must be a `SimulatorError` (`simulator.ts:54-61`): `new SimulatorError(httpStatus, { category, code, message, retryable, details? })`. Categories are the contract's `Error.category` enum: `input_validation`, `simulator_failure`, `timeout`, `cancelled`, `infrastructure`, `authentication`, `conflict`, `not_found` (`simulator-service.openapi.yaml:338-350`). The worker copies category, code, message, retryable and details into the job's error (`worker.ts:85`), and the platform's `JobError` accepts the same categories plus `access_revoked` (`platform-api.openapi.yaml:1484-1493`).

How the worker reads an error:

| What the adapter throws | Worker behaviour | Code |
|---|---|---|
| `category: "infrastructure"`, `retryable: true`, status ≠ 404, code ≠ `checksum_mismatch` | **Transient.** Back off (1 s · 2^(n-1), at most 60 s) and retry the same step. The 8th transient failure in a row fails the job with `simulator_unavailable`, so there are at most 7 backoff delays (1 + 2 + 4 + 8 + 16 + 32 + 60 s, about two minutes). | `worker.ts:87`, `worker.ts:239-249` |
| status 404 from `status()`, `results()` or `artifact()` | The job fails with `job_lost`, "simulation service restarted; job lost". Use status 404 only for a run the frontend no longer knows; never pass on an S3 404 for a missing object (section 4, S3 errors) | `worker.ts:84`, `worker.ts:203`, `worker.ts:362` |
| 404 from `cancel()` | Treated as terminal; the next status read reports the run lost | `worker.ts:330` |
| code `checksum_mismatch` or `size_mismatch` from `artifact()` | The job fails, nothing is committed | `worker.ts:361` |
| any other `SimulatorError` (4xx, `authentication`, non-retryable, including one thrown from `results()`) | The job fails at once with that structured error, without `release()` | `worker.ts:233`, `worker.ts:310`, `worker.ts:363` |
| anything that is not a `SimulatorError` (for example a raw S3 SDK error) | **Not handled as a simulator failure.** The step is logged as "simulation job step failed" and retried on the next pass with no backoff and no bound | `worker.ts:234`, `worker.ts:155-157` |

So the adapter must wrap every transport, S3 and parsing failure in a `SimulatorError`. Use the same codes as the HTTP client where they fit: `simulator_unreachable` (no response), `simulator_http_error` (an unstructured non-2xx), `simulator_bad_response` (unparseable body), `simulator_read_failed` (a reset during download), all `infrastructure` and retryable (`simulator.ts:63-64`, `simulator.ts:99`, `simulator.ts:108`, `simulator.ts:112`, `simulator.ts:169`). The HTTP client treats a structured error as retryable when the status is ≥ 500 unless the body says otherwise (`simulator.ts:106`); do the same.

**Timeouts.** The HTTP client aborts each request after 30 s (`simulator.ts:96`). The adapter should set its own per-request timeout for the frontend and for S3, and report a timeout as `simulator_unreachable`. Long S3 transfers are fine: the worker renews its lease every third of 120 s while a step runs (`worker.ts:148-152`).

### Methods

**`capabilities()`** returns `Capabilities` (`openapi.yaml:243-265`): `simulator`, `simulator_version`, `contract_version` (`1.x.y`), `parameters_schema` (JSON Schema 2020-12 for `parameters`), `accepted_inputs` (`name`, `media_types`, `required`, optional `max_bytes`), `supports_cancel`, optional `max_request_bytes`.

- The worker calls it at the start of every pass, cached for 60 s (`worker.ts:106-118`, `worker.ts:122`), and stores the result in `simulator_capabilities` under the single key `default` (`simulations.ts:26`, `simulations.ts:108-111`).
- If it throws, the worker logs a warning and falls back to the stored row (`worker.ts:113-116`). With no capabilities at all, submits are treated as transient failures (`worker.ts:190`).
- The API validates every submission against the stored row: input names and required inputs (`simulations.ts:145-148`), `max_bytes` and `media_types` per input (`simulations.ts:175-176`), and `parameters` against `parameters_schema` with Ajv 2020, formats not validated (`simulations.ts:84-95`, `simulations.ts:149`).
- **`max_request_bytes` is not enforced by the platform.** Neither the API nor the worker checks the combined input size against it (nothing in `apps/api/src/simulation/` reads it). If punderfill has an aggregate input limit, the adapter must check the sum of `inputs[].size` in `submit()` before uploading anything and throw `input_validation` (not retryable, a non-404 4xx status), so the job fails at once with a clear message. Adding the same check to `Simulations.submit` would refuse the request earlier; that is a small platform change, not built.
- The first successful call in a process sets `capabilitiesReported` (`worker.ts:101-103`), which gates bundle seeding (section 7).
- For punderfill everything comes from configuration, with `supports_cancel: false` (ADR-024).

**`submit(request)`** returns a `Run` (`openapi.yaml:302-318`): required `run_id`, `status`, `simulator_version`, `created_at`; optional `progress` (0–1), `started_at`, `ended_at`, `error`.

- `idempotencyKey` is `${job_id}.${attempt}` (`worker.ts:305`). It stays the same until the outcome of that attempt is known: the attempt is recorded as sent in the same transaction as the last lease check before the call (`worker.ts:301`), a transient failure retries with the same key (`worker.ts:309`), and only a run that later fails with a retryable `infrastructure` error moves to the next attempt (`worker.ts:251-262`). `max_attempts` defaults to 3 including the first (`simulations.ts:199`, `worker.ts:277-278`, `worker.ts:253`), so there are at most 2 resubmissions, and none while a cancel is requested.
- **Unknown outcome** means: the attempt was sent (`submitted_attempt = attempt`) but no run ID was recorded, because the response was lost or the worker crashed. The worker then calls `submit` again with the same key and expects the run the simulator first accepted. A cancel requested meanwhile is recorded and forwarded once the run is known (`worker.ts:186-191`, `worker.ts:322`), but only on a backend with `supports_cancel: true`: with `supports_cancel: false` the API refuses that cancel with 409 `not_cancellable` (`simulations.ts:308`, `simulations.ts:312-314`). The adapter must return the same run for the same key if it possibly can (section 4, "Submit dedup").
- `inputs` are already read, re-authorised and verified against their pinned SHA-256 (`worker.ts:281-290`). `bytes` is the whole input in memory.
- `timeoutS` is `SIMULATION_TIMEOUT_S` (`worker.ts:297`). The platform deadline is `timeoutS` + 120 s from the submit (`worker.ts:315-317`).
- `platformRef` is correlation only (`job_id`, optional `request_id`); never user data (`simulator.ts:34-35`).
- The returned `run_id` is the only thing the worker keeps (`simulation_runs.simulator_run_id`, text, `apps/api/migrations/0015_simulation_jobs.sql:68`). Every later call gets only this string, possibly from a new job-worker process. It must therefore encode everything the adapter needs later, or be a key to a durable lookup (section 4, run handle). Keep it ≤ 128 characters (contract `RunId`, `openapi.yaml:206-209`). The worker logs it (`worker.ts:319`, `worker.ts:403`), so it must not contain bucket names, S3 paths or other real locations.
- `simulator_version` from the submit answer is stored on the simulation run (`worker.ts:314`) and overwritten at commit with the `simulator_version` of the `status()` answer that said `succeeded` (`worker.ts:208`, `worker.ts:371`). Lineage shows it. So `status()` must report the version the run was submitted with, not whatever the configuration says at poll time.
- Status `running` maps to job `running`; anything else non-terminal maps to `queued` (`worker.ts:312`).

**`status(runId)`** returns a `Run`.

- `succeeded` → commit (`worker.ts:208`). `failed` → `run.error` becomes the job error, or a default `simulator_failure`/`failed` (`worker.ts:251-265`). `cancelled` → job cancelled (`worker.ts:210-213`). `running` → `running`; any other value → `queued` (`worker.ts:218`). The adapter must therefore never return a non-terminal status it can't map (see section 4, `status()`).
- `progress` is used when it is a number, else the last value is kept (`worker.ts:219`). Omit it when unknown; never invent it.
- `started_at` is used once, when the job first reaches `running` (`worker.ts:220-228`).
- A run the backend no longer knows must throw `SimulatorError` with status 404 (category `not_found`). That is how the worker reports a lost job (`simulator.ts:14-15`, `worker.ts:203`).
- The worker reads the remote status before applying its deadline, so a run that finished while the worker was down is still committed (`worker.ts:207-208`).

**`cancel(runId)`** returns `accepted`, `not_cancellable` or `terminal` (`simulator.ts:37`, `simulator.ts:140-149`). The worker calls it only when `supports_cancel` is true (`worker.ts:215`, `worker.ts:327`). With `supports_cancel: false` it is never called. Implement it anyway, returning `not_cancellable`.

**`results(runId)`** returns a `ResultManifest` (`openapi.yaml:320-336`): `run_id`, `simulator_version`, and `artifacts[]` with `name` (`^[A-Za-z0-9._-]{1,128}$`), `media_type`, `size`, `sha256` (64 lowercase hex), optional `description`. Called only after `status` said `succeeded` (`worker.ts:346`). The worker checks the sizes before any download (`worker.ts:348-355`): one artefact over the file limit (`MAX_FILE_BYTES`, 50 MiB, `files/files.ts:17`) or a total over `MAX_RUN_OUTPUT_BYTES` (200 MiB, `worker.ts:67`) fails the job with `output_too_large`. So `size` must be exact before download, and `sha256` must be known before `artifact()` is called. The worker applies these limits only after `results()` returns, so an adapter that has to download objects to hash them must apply the same limits itself first (section 4, `results()`).

**`artifact(runId, { name, sha256, size })`** returns the bytes, verified against the `sha256` and `size` from the manifest (`simulator.ts:47-48`). Stop reading past `size` and throw `size_mismatch` (`infrastructure`, not retryable; `simulator.ts:174-177`). A wrong digest or length throws `checksum_mismatch` (`simulator.ts:184-186`). The worker builds the output path as `<output_folder>/<name>` (`worker.ts:358`), so names must keep the `ArtifactName` pattern (no `/`). The pattern admits `.` and `..`, but platform file names refuse them (`files/files.ts:37-39`), and only at commit, after every download; refuse them when translating the manifest.

**`release(runId)`** frees simulator-side data for a terminal run. Best effort: the worker ignores failures (`worker.ts:402-404`). The worker calls it:

- after a successful commit (`worker.ts:391`), including a success first seen after the platform deadline (the remote status is read before the deadline check, `worker.ts:199-208`);
- after a remote `cancelled` (`worker.ts:212`) or a remote `failed`, whether resubmitted or final (`worker.ts:260`, `worker.ts:264`);
- after the worker's own `output_too_large` (`worker.ts:354`).

It is **not** called on the platform timeout path (a non-terminal run past its deadline, or one that can't be asked about then: `worker.ts:195-197`, `worker.ts:204`, `worker.ts:214-216`), after a `checksum_mismatch`/`size_mismatch` or a lost job (`worker.ts:361-362`, `worker.ts:203`), after any other error from `results()` or `artifact()` (`worker.ts:363`, `worker.ts:233`), after a refused output commit (`worker.ts:376-378`) or after a failed one (`worker.ts:380-383`). Size the vendor's S3 lifecycle rule for those runs.

### Invariants the worker depends on

1. **Same key, same run.** A repeated `submit` with the same `idempotencyKey` returns the run first accepted.
2. **Status only moves forward.** `queued` → `running` → one terminal state. The worker writes whatever non-terminal status it reads (`worker.ts:220-224`), so a `running` → `queued` answer would move the job backwards. A terminal status never changes.
3. **A lost run is a 404.** Never report a lost job as `queued` or `running`, or it waits until the deadline.
4. **Manifest sizes and digests are exact** and known before `artifact()`; `artifact()` bytes match them.
5. **Results only after `succeeded`**, and stable until `release`.
6. **`run_id` alone is enough** to resume, from any job-worker process.
7. **Capabilities are honest.** `supports_cancel` false unless cancel works; `parameters_schema` and `accepted_inputs` are what the backend accepts.
8. **Every failure is a `SimulatorError`** with the right category and `retryable`.

## 3. punderfill facts

Everything here is from the Product Owner's notes of 2026-11-21 in ticket 21's Comments. Nothing else is known in this repository.

**Confirmed:**

- `punderfill-frontend` is the only entry point. Its job table and queue live in memory. `punderfill-worker` runs one pod per GPU and pulls jobs from the frontend over HTTP. No database, no external queue.
- Endpoints: `GET /healthz`, `POST /v1/jobs`, `GET /v1/jobs/{job_id}`, `GET /v1/results/{request_key}`.
- Flow: upload the input CSV to S3, `POST /v1/jobs` (202 with `job_id`), poll the status, `GET /v1/results/{request_key}` for a manifest, download the files from S3.
- Terminal statuses: `succeeded`, `failed`, `cancelled`.
- Limits: `max_wall_s` ≤ 900. Defaults are 8 workers and a queue limit of 16. When full, it answers 503 with `Retry-After`.
- Auth: none. The frontend is a ClusterIP service over HTTP, with no Ingress. A NetworkPolicy controls access; external platforms can't reach it by default.
- Files: input and output go through S3 only, with no shared disk.
- A frontend restart loses its jobs (consequence of the in-memory job table).

**Unconfirmed or unknown:**

- Names of the pending and running statuses.
- A cancel endpoint (none confirmed).
- Submit deduplication (`request_key` might act as one).
- Whether the manifest carries checksums and sizes.
- A version header or version field (`X-Simulator-Version` or equivalent).
- A capabilities or parameter-schema endpoint (none exists).
- A download or presigned-URL endpoint (none confirmed).
- The S3 key layout, and who may write and read which bucket.
- Where `request_key` comes from (returned by the submit, or supplied by the caller).
- How the request body of `POST /v1/jobs` is shaped, and how several inputs are passed (the notes mention one input CSV).
- How the 404 or other answer for an unknown job looks, and the error body format.
- Retention of results in S3.

## 4. Mapping

Legend: **confirmed** = a ticket 21 fact; **assumed** = the adapter's plan, which depends on an unconfirmed vendor behaviour; **unknown** = needs a vendor answer (section 5) before it can be built.

| Our side | punderfill | Gap | Adapter handling | State |
|---|---|---|---|---|
| `capabilities()` | No endpoint | No capabilities endpoint; whether the vendor reports a version elsewhere is unknown (Q4) | Return a `Capabilities` object built from configuration, with `supports_cancel: false`. Optionally call `GET /healthz` first and throw `simulator_unreachable` if it fails, so an outage shows as a warning rather than a fresh report. | confirmed (no endpoint); handling assumed |
| `submit()` inputs | Upload the input CSV to S3, then `POST /v1/jobs` | The platform sends every input in the request; punderfill reads from S3. Ticket 21 describes one input CSV; whether punderfill accepts other counts or formats is unknown (section 5, Q5). | Upload each `SimulatorInput.bytes` to `<input-bucket>/<input-prefix>/<token>/<name>`, where `<token>` is derived from `idempotencyKey` (for example the first 32 hex characters of its SHA-256), so a retry of the same attempt writes to the same keys. Before overwriting an existing object, compare its SHA-256: a different one means a same-key, different-manifest request, which the platform contract answers with 409 (`openapi.yaml:68-69`); throw `conflict` (non-retryable) instead of overwriting. Digests alone aren't enough: the whole request (input names, media types, digests, parameters, timeout) must match, as the mock checks (`apps/mock-simulator/mock_simulator/server.py:304`), so store a digest of the full manifest under the key and compare it before any upload or POST. Send SHA-256 with the upload if S3 supports it. Check `max_request_bytes` first (section 2). Then `POST /v1/jobs` with the S3 locations and parameters. No format conversion in platform code. | upload flow confirmed; key layout and body unknown |
| Run handle (`run_id`) | `job_id` from the 202; `request_key` (source unknown) | The worker keeps only `run_id`, logs it, and later calls come from any process, possibly after a restart or a configuration change | Return an **opaque handle** (for example `pf1.` + base64url of the vendor `job_id`, `request_key`, `<token>`, a short configuration revision and a short version ID), ≤ 128 characters, with no bucket names or paths. Resolve the S3 locations from configuration at call time, keyed by the revision, so a handle stays usable after a configuration change (keep old revisions until their runs have drained). If the vendor IDs don't fit in 128 characters, use a durable lookup instead: an adapter-owned table keyed by a short handle, which needs a migration (a platform change, not built). | assumed |
| `submit()` answer | 202 with `job_id` | `request_key` source unknown; no `Run` fields | Build a `Run`: `run_id` is the handle above; `status` from the answer or `queued`; `simulator_version` fixed at submit time (row below); `created_at` now. | assumed |
| Submit dedup (`idempotencyKey`) | Unknown. Ticket 21 confirms `request_key` only for result lookup (`GET /v1/results/{request_key}`); it says `request_key` *might* act as a submit key | If the POST was accepted but its 202 was lost, the worker retries with the same key; a second GPU job is then possible | If the vendor confirms that a caller-supplied key makes a repeated `POST /v1/jobs` return the original job (also after a frontend restart, for at least the job's lifetime), set it from `idempotencyKey` and build the same handle from the replayed answer. A caller-supplied `request_key` alone does not prove this. Until confirmed: a duplicate is possible after a lost reply, and the platform follows only the job of the answer it received (section 7). | unknown |
| `timeoutS` | `max_wall_s` ≤ 900 | Default `SIMULATION_TIMEOUT_S` is 3600 | Set `SIMULATION_TIMEOUT_S` ≤ 900 for this deployment. In the adapter, pass `timeoutS` as `max_wall_s` if that is a request field, and refuse (`input_validation`) a value over 900 rather than clamp silently. | limit confirmed; field unknown |
| 503 + `Retry-After` (queue full) | Confirmed | The worker ignores `Retry-After` | Throw `infrastructure`, retryable, code for example `simulator_busy`. The worker backs off at most 7 times (about two minutes in total) and fails the job with `simulator_unavailable` on the 8th failure (`worker.ts:239-249`). | confirmed; consequence in section 7 |
| `status()` | `GET /v1/jobs/{job_id}` | Pending and running names unknown | Map `succeeded`, `failed`, `cancelled` as is, and the vendor's confirmed running and pending names to `running` and `queued`. **An unrecognised value is an error, never a guess:** throw `SimulatorError` (status 502, `infrastructure`, code `unknown_status`, retryable, the value in `details`), so the job backs off and, if the value persists, fails with `simulator_unavailable` instead of moving silently. **Backward steps** (vendor pending after running): the adapter keeps no state, so it can't stop them by itself. Either the vendor confirms they can't happen (Q2), or the worker keeps `running` once reached (a platform change at `worker.ts:218`: don't write `queued` over a `running` job; not built). | terminals confirmed; others unknown |
| Lost job | In-memory table: a frontend restart forgets jobs | How an unknown job is answered | Translate the vendor's "unknown job" answer (expected 404) into `SimulatorError(404, { category: "not_found", code: "job_lost", … })`. The worker then fails the job with "simulation service restarted; job lost" (`worker.ts:203`). | behaviour confirmed; answer format unknown |
| `status().error` | Unknown error format | Platform needs `category`, `code`, `message`, `retryable` | `simulator_failure`, code from the vendor or `failed`, message truncated to 2000 characters. Use `infrastructure` + retryable only for failures the vendor documents as safe to rerun (a lost GPU worker): those are resubmitted with the next attempt's key, at most 2 times (3 attempts in all, including the first), and not while a cancel is requested (`worker.ts:253`). | unknown |
| `status().progress`, `started_at` | Unknown | | Pass them through if the vendor reports them; otherwise omit. | unknown |
| `cancel()` | No confirmed endpoint | D-06 "stop the simulations too" can't stop a punderfill job | `supports_cancel: false`. The API then refuses a cancel of a submitted job with 409 `not_cancellable`, "This simulator can't cancel simulations; the simulation will continue and finish on its own." (`simulations.ts:312-314`), and D-06 reports the outcome `not_cancellable` (`simulations.ts:339`). A job whose current attempt was never sent is cancelled at once only when no job-worker holds its lease (`simulations.ts:304-310`); while one does, the API only records the request, and the worker ends the job as cancelled at its next step if it still hasn't sent it (`worker.ts:188-189`). A job whose submit outcome is unknown (`simulations.ts:308`) gets 409 `not_cancellable` like a submitted one. `cancel()` returns `not_cancellable`. | no cancel endpoint confirmed (absence not confirmed either) |
| `results()` | `GET /v1/results/{request_key}` → manifest; files in S3 | Manifest checksums and sizes unknown; the worker's size limits apply only after `results()` returns | 1. Read the manifest and translate each output to an `ArtifactName`; refuse (non-retryable `simulator_failure`, code `invalid_artifact_name`) names that don't match `^[A-Za-z0-9._-]{1,128}$`, and `.` and `..`, rather than rewriting them. 2. **Metadata-only size pass:** take every size from the manifest or an S3 `HeadObject`, with no object-body GET. 3. If any artefact is over `MAX_FILE_BYTES` (`files/files.ts:17`) or the total is over `MAX_RUN_OUTPUT_BYTES` (`worker.ts:67`), throw `SimulatorError` (status 413, `simulator_failure`, code `output_too_large`, not retryable) before downloading anything; give the adapter the same limits the worker uses (both are exported constants; `main.ts` uses the defaults). The job then fails without `release()` (section 2). 4. Only then, if the vendor provides no SHA-256, stream each object once through SHA-256, stopping with `size_mismatch` if it is longer than its size. | endpoint confirmed; contents unknown |
| `artifact()` | S3 download | | Download the object and verify it against the `sha256` and `size` from `results()`, with the same `size_mismatch` / `checksum_mismatch` behaviour as `simulator.ts:155-188`. Simplest safe design: stateless, so the object is read twice (once to hash, once to deliver) and any change between the two reads is caught. Alternative: spool to a temporary file in `results()`. Don't hold a second in-memory copy: the worker already buffers up to 200 MiB per run. | assumed |
| Version metadata (`simulator_version`) | Unknown | Lineage records the version of the simulator that produced each output | Use the vendor's version if it reports one. Until then use a configured value (for example `punderfill-<deployed release>`), fixed **at submit time** and carried in the run handle (or the durable lookup), so `status()` reports the version the run was submitted with. The worker overwrites the stored version from `status()` at commit (`worker.ts:371`), so reading the configuration at poll time would label an old run with a new release. Lineage then shows the configured version, not one the service reported; say so in the deployment notes. | unknown |
| `release()` | No delete endpoint confirmed | Inputs and outputs stay in S3 | Best effort: delete the input objects the adapter uploaded for this run (located from the handle and the configuration revision), if the adapter may. Leave outputs to the vendor's retention unless the vendor allows deletion. Swallow and log failures. | unknown |
| Service auth (`SIMULATOR_TOKEN`) | None; NetworkPolicy only | ADR-018's bearer token doesn't apply | No token. Access control is the NetworkPolicy (section 7). The mock keeps its token. | confirmed |
| Error categories | Unknown | | 4xx validation → `input_validation`; 5xx/unreachable/timeouts → `infrastructure` retryable; unknown job → `not_found` 404; checksum or size problems → `checksum_mismatch` / `size_mismatch`. | assumed |
| S3 errors | S3 only | An S3 404 forwarded as is would read as a lost job (`worker.ts:362`) | Map by cause, never with interface status 404: **transient** (network error, timeout, 5xx, throttling such as `SlowDown`) → `infrastructure`, retryable, status 503; **access denied** (403, `AccessDenied`, expired or invalid credentials) → `authentication`, not retryable, status 403 (the job fails at once and an operator must fix IAM); **missing object** (`NoSuchKey`, `NoSuchBucket`, 404 from `HeadObject`/`GetObject`) while the frontend still knows the job → `simulator_failure`, code `output_missing`, not retryable, status 502. | assumed |

## 5. Questions for the vendor

Each answer changes the adapter. Until it comes, the adapter does what the last line of each item says.

1. **Submit deduplication.** Can the caller set `request_key` (or another key) so that a repeated `POST /v1/jobs` returns the existing job? For how long, and does it survive a frontend restart? *Why:* the job-worker retries a submit whose answer it never saw with the same key (`worker.ts:305`, `worker.ts:309`) and expects one job. *Until then:* a duplicate GPU job is possible after an accepted POST loses its reply; the platform follows only the job whose answer it received.
2. **Status names and transitions.** What is the full list of status names, and which are pending and running? Can a job move backwards (for example running → pending after a worker pod is lost)? Is progress reported? *Why:* the worker writes every non-terminal status it reads (`worker.ts:218-224`). *Until then:* unknown values are errors (section 4), and backward steps need the platform change noted there.
3. **Checksums and sizes.** Does the results manifest include SHA-256 and byte sizes per file? Are objects uploaded with an S3 SHA-256 checksum? *Why:* the worker refuses oversized outputs from the manifest and verifies every artefact (`worker.ts:348-361`). *Until then:* sizes from `HeadObject`, SHA-256 computed by the adapter, which only catches corruption after the object was written.
4. **Version metadata.** Does any response carry the simulator or model version? *Why:* lineage records `simulator_version` per run. *Until then:* a configured version.
5. **Inputs and the request body.** What does `POST /v1/jobs` take: S3 URIs, a key prefix, parameter names? How are several input files passed (the platform's runs have several named inputs; the notes mention one CSV)? Which media types? *Why:* `accepted_inputs` and `parameters_schema` must describe what punderfill really accepts, and the platform does no domain conversion. *Until then:* the adapter can't be finished; the configuration describes the mock's three named inputs.
6. **S3 access and layout.** Which bucket and prefix may the job-worker write inputs to and read outputs from? Which key layout does punderfill expect and write? Can the job-worker delete its own inputs, and outputs after download? What lifecycle rule applies? Workload identity or static keys? *Why:* the adapter needs least-privilege access, and nothing else of the platform's may be in those buckets. *Until then:* placeholders; `release()` does nothing it isn't allowed to do.
7. **Cancellation.** Is there a cancel endpoint (none is confirmed), or will there be one? Which states can be cancelled, and what does a cancelled job leave in S3? *Why:* D-06. *Until then:* `supports_cancel: false`, and the user is told the simulation will finish.
8. **Job retention after a restart.** What does `GET /v1/jobs/{job_id}` answer for a job the frontend no longer knows (status code and body)? Do results stay readable through `GET /v1/results/{request_key}` after a restart if the job had finished? *Why:* the adapter must turn a lost job into a 404, but must not lose outputs that are already in S3. *Until then:* 404 means lost; finished results after a restart are not recovered.
9. **Limits.** Is `max_wall_s` a per-job request field? What other limits apply (input size per file and per request, number of files, output size, request rate)? How long can the queue stay full? *Why:* capabilities carry `max_bytes`, and the worker gives up after about two minutes of 503s. *Until then:* `SIMULATION_TIMEOUT_S` ≤ 900, conservative `max_bytes` and `max_request_bytes` in configuration, and the adapter enforcing `max_request_bytes` (section 2).
10. **Error formats.** What do 4xx, 5xx and failed-job errors look like? Which failures are safe to rerun? *Why:* the worker resubmits only `infrastructure` + `retryable` failures. *Until then:* failed jobs are `simulator_failure`, not retried.
11. **Auth and NetworkPolicy.** Who writes and owns the NetworkPolicy? Is the job-worker identified by namespace and pod labels? Will an auth mechanism be added later? *Why:* the job-worker must be the only platform caller (ADR-024). *Until then:* NetworkPolicy only.

## 6. Acceptance tests

Phase 6 gate (spec AC-14, adapter part): "the Phase 6 gate verifies the punderfill adapter against recorded punderfill responses in the company environment". GPU and numerical validation are separate (ADR-024).

**Exists today (mock side, keep passing):**

- **AC-14 contract suite:** `tests/simulator-contract/test_contract.py`, run with `PYTHONPATH=apps/mock-simulator python -m unittest discover -s tests/simulator-contract -v` (README › Mock Simulator contract tests) and in CI by `.github/workflows/simulator-contract.yml`. It validates the Mock Simulator's HTTP responses against the OpenAPI document. It tests the HTTP contract, not the `Simulator` interface, so it can't run against the adapter.
- **Worker behaviour:** `apps/api/test/simulations.test.ts` drives the real `SimulationWorker` with `HttpSimulatorClient` against the Python mock, and injects faults with a `fake(overrides)` wrapper over the `Simulator` interface (`simulations.test.ts:476-481`). It covers capabilities (`:116`), the end-to-end run with lineage (`:131`), failure, timeout, transient resubmission and checksum fixtures (`:317-363`), cancel without the capability (`:393`), a lost job (`:412`), a lost submit answer retried with the same key (`:486`), an outage (`:563`), output limits (`:600`) and a success committed past the deadline (`:753`).
- **Process and seeding:** `apps/api/test/simulation-job-worker-process.test.ts` (the real job-worker process records capabilities and seeds bundles) and `apps/api/test/domain-bundles.test.ts` (seeding, preset checks against the parameter schema).

**The company builds (none of this exists yet):**

1. **Adapter tests from recorded responses.** Record real punderfill HTTP exchanges and S3 objects in the company environment, with company-approved tools, and replay them to the adapter (a stub HTTP server plus an S3-compatible store). The recordings and any real names stay in company systems, not in this repository. Cover:

   | Behaviour | Interface invariant (section 2) |
   |---|---|
   | Capabilities from configuration; `supports_cancel: false`; schema accepts the bundle presets' fixed parameters | 7 |
   | Submit uploads every input to its deterministic key and posts the job; the handle contains no bucket name or path | 1, 6 |
   | **Lost reply:** the POST is accepted but its reply is dropped; a fresh adapter instance retries with the same key; expect one vendor job and the original run ID. If the vendor can't deduplicate, this test can't pass: record that as a launch decision (section 8), not as a passing test | 1 |
   | Same key, different request: (a) an input object with another SHA-256, (b) identical input bytes with only `parameters` changed. Both → `conflict` before any upload or vendor POST, nothing overwritten | 1 |
   | Aggregate input size over `max_request_bytes` (each input within `max_bytes`) → `input_validation` before any upload | 7 |
   | After a job-worker restart (fresh adapter) and after a configuration change (new revision): `status()`, `results()`, `artifact()` and `release()` still work from the stored handle, and `status()` reports the submit-time `simulator_version` | 6 |
   | Each recorded status maps correctly; `running` followed by an unknown value → `unknown_status` error, the job never goes back to `queued` | 2 |
   | Unknown job after a frontend restart → 404 → `job_lost` | 3 |
   | 503 + `Retry-After`, unreachable frontend, S3 transient errors and timeouts → `infrastructure`, retryable; S3 access denied → `authentication`; S3 missing output while the job is known → `output_missing`, never `job_lost` | 3, 8 |
   | A failed job → structured `simulator_failure` with the vendor's code | 8 |
   | Manifest → exact sizes and SHA-256; a changed or truncated object → `checksum_mismatch` / `size_mismatch` | 4, 5 |
   | One artefact over 50 MiB, and many artefacts each within it but over 200 MiB in total → `output_too_large` with **zero** object-body GETs (count GETs in the S3 stub) | 4 |
   | Output names that don't fit `ArtifactName`, and `.` and `..`, are refused when the manifest is translated, before any download | 4 |
   | `release()` deletes only what the adapter may delete, located from the handle; failures are swallowed | — |
   | No platform credential appears in any request to punderfill or its buckets | ADR-024 |

2. **Worker integration.** Run `SimulationWorker` with the adapter in place of `HttpSimulatorClient`, on a test database, using the same helpers as `simulations.test.ts` (`worker({ simulator })`, `drive`, `fake`). The cases in `simulations.test.ts` listed above are the checklist (the aggregate output limit is `:828`); skip only those that need cancel support.
3. **End to end in the company environment.** Apply the `underfill` bundle to a fresh workbench, run a preset (for example `underfill_quick_preview`) on pinned inputs through the adapter and the real punderfill, and check that the outputs are committed as workbench files with lineage: `generated_by` → the simulation run (simulator version, parameters, job), `used` → each pinned input version with its SHA-256, the tool execution, the agent run and the snapshot (the same checks as AC-10's simulation parts, `simulations.test.ts:132`). Also check a D-06 cancel shows "the simulation will continue".
4. **Seeding, both ways.** On a fresh database, the job-worker on the adapter seeds the bundle (`domain bundles seeded`). On a database **already seeded** under the mock, seeding reports the versions `unchanged` without re-checking the presets against the new schema (`library.ts:280-287`; the check runs only on insert, `library.ts:174`), so the test must also submit each preset through the adapter and expect it to be accepted, not just look for the seeding log line.

## 7. Deployment notes

- **Network.** punderfill is a private ClusterIP with no Ingress. A Kubernetes NetworkPolicy allows the job-worker as the only platform caller (ADR-024, AR-12.8, security-boundaries §6). The API and agent-worker get no route to it. The Mock Simulator is not deployed in production (deployment.md › open questions, item 5).
- **Config and secrets.** The adapter needs the frontend URL, the S3 input and output locations, and S3 access for those buckets only (a secret if static keys; none with workload identity). It needs no token for punderfill. The job-worker's other secrets are unchanged (deployment.md › job-worker). Add every new variable to `docs/architecture/deployment.md` with secrets marked, and to the job-worker row in security-boundaries.md (it lists "Simulator Service token" today).
- **Capabilities configuration.** The adapter reports `simulator`, `simulator_version`, `contract_version`, `parameters_schema`, `accepted_inputs` and `supports_cancel: false` from configuration (for example a JSON file mounted from a ConfigMap). Keep it versioned with the punderfill release it describes. The API refuses submissions that don't match it (`simulations.ts:143-176`).
- **Bundle seeding depends on it.** The job-worker seeds the built-in Domain Bundles once per start, only after this process has read capabilities from its configured simulator (`main.ts:88`, `seed.ts:138-156`, `worker.ts:101-103`). Preset fixed parameters are checked against `parameters_schema` (`presets.ts:105-111`). If the configured schema rejects a preset's fixed parameters (today `{ "detail": "summary" }` and `{ "detail": "detailed" }` in `apps/api/domain-bundles/underfill/bundle.json`), the whole seed fails, is logged as `domain bundle seeding failed`, and is retried every 60 s. The presets also submit inputs named `layout`, `recipe` and `material`, which must be in `accepted_inputs`. Align the bundle (ticket 35) and the configured schema before the first deployment. **On a database already seeded under the mock**, this check doesn't run again: an existing version with identical content is reported `unchanged` without the schema check (`library.ts:280-287`; the check is in `insertVersion`, `library.ts:174`). Seeding then succeeds and the first preset submission fails instead, when the API validates the merged parameters (`simulations.ts:149`). Check presets by submitting them after a switch (section 6, test 4).
- **Timeout.** Set `SIMULATION_TIMEOUT_S` ≤ 900 (`max_wall_s`). The worker records a deadline of `SIMULATION_TIMEOUT_S + 120` s once a submit reply is recorded (`worker.ts:315`), and stops polling after it. This isn't a hard bound: an in-flight submit has no deadline yet, and a run whose terminal status was read before the deadline is still downloaded and committed after it (`worker.ts:207`).
- **Known limits that also apply to the adapter:**
  - A simulator that can't recognise a retried submit key can end up with a second run after a crash, a lost answer, or a worker that pauses between its last lease check and the POST (conventions › Simulations; `worker.ts:298-300`). For punderfill this applies until Q1 is answered.
  - Jobs aren't bound to a backend, and all job-workers share one `simulator_capabilities` row (`simulations.ts:26`). A rolling update with mixed backends can mark healthy jobs `job_lost` and run a job on a backend other than the one that admitted it (section 1, drain before switching). The shared row also means a preset may be checked against the other backend's schema (ticket 34).
  - A queue that stays full for longer than the backoff bound (about two minutes) fails jobs with `simulator_unavailable`.
  - A run's outputs are buffered in memory until they commit, up to 200 MiB per run.
  - Runs that end on the platform timeout path, an integrity failure, a lost job or a refused or failed output commit are never released (section 2, `release`), so their S3 data stays until the vendor's retention removes it.
  - A structured refusal on a status read past the deadline is reported as `timeout`.

## 8. Open items

**Product Owner:**

- Get the vendor's answers to section 5 and record them in ticket 21 or a new ticket.
- Ticket 35: the final preset parameters and input names, so that the bundle matches what punderfill accepts.
- Decide where adapter recordings and company-only tests live, and who runs the Phase 6 gate.
- Company IT (deployment.md open questions 5 and 7): the NetworkPolicy, the S3 buckets and IAM, and how pods get S3 access.
- Decide whether a submit duplicate risk is acceptable for launch if the vendor has no deduplication (the lost-reply test in section 6 can't pass then).
- **Bundle and punderfill must agree.** Seeding checks only the presets' fixed parameters (`presets.ts:105`): on a fresh database, a `parameters_schema` that rejects `detail` fails the seed; on an already-seeded database the identical version is `unchanged` and isn't re-checked (`library.ts:280`). Input names and media types (`layout`/`recipe`/`material` as JSON) are never checked at seeding; a mismatch with `accepted_inputs` passes seeding on either database and fails at submission (`simulations.ts:145`, `:175`). Ticket 35 must align the bundle with what punderfill accepts.
- **Timeout:** `SIMULATION_TIMEOUT_S` defaults to 3600, above punderfill's `max_wall_s` ≤ 900. Set it for the punderfill deployment.
- **`Retry-After`:** the worker ignores it and gives up after about two minutes of 503s. Accept that, or make the backoff bound configurable or honour `Retry-After` (a platform change).
- Approve the platform changes this adapter needs: the lint boundary for the vendor-bucket client (section 1), the backend switch and `SIMULATOR_TOKEN` check in `main.ts`, and, if wanted, backend affinity, a monotonic `running` status in the worker, a `max_request_bytes` check in the API, and a durable run lookup.

**Vendor:**

- Answers to questions 1–11, and a test environment where responses can be recorded.
- A cancel endpoint, deduplication and version metadata, if they will be added.
