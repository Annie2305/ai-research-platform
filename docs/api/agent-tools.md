# Agent Tool Contracts

| | |
|---|---|
| **Spec** | [v0.4](../specs/ai-research-platform-spec.md), AR-4 |
| **Status** | Phase 0 contract. Accepted with spec v0.4 (signed off 2026-11-13). Changes go through an ADR. |
| **Date** | 2026-11-13 |
| **Resolves** | R-04, R-15 (tool allowlist), R-08 (execution mode) |
| **Related ADRs** | ADR-012, ADR-015, ADR-016, ADR-018, ADR-023 |

The MVP has **exactly 8 builtin tools**, plus `preset` and `script` tools defined as data in the Library ([below](#library-defined-tools-adr-023)). A regression test asserts that the registered **handler** set equals the 8 builtin handlers plus the two dispatchers (security-boundaries I-1). The v0.2 tool names are unchanged [C]. `run_code` (ADR-002) is replaced by **`run_python`** (ADR-015).

## Common rules

- Every tool becomes a pi-agent-core `AgentTool` ([pi-integration.md §5](../architecture/pi-integration.md#5-tools)). Input schemas are JSON Schema 2020-12. Unknown properties are rejected (`additionalProperties: false`).
- Every invocation:
  1. passes Pi's `beforeToolCall` check against the central authorisation module, which holds the call to the run's user's role at that moment: `agent.run` (owner or editor, PR-1.4) plus the tool's permission, so a user demoted or removed after the run was admitted gets `forbidden` or `not_found` on the next call (ADR-007; ticket 24). Denials, and every `run_simulation` and `run_python` call, are audit events (AR-13.4),
  2. authorises every resource it touches,
  3. writes a `tool_executions` row, and
  4. honours the `AbortSignal`.
- All tools run sequentially (`toolExecution: "sequential"`).
- **Errors** are returned as `isError: true` results carrying a stable `code` in `details`:

  `forbidden`, `not_found`, `validation_failed`, `version_conflict`, `payload_too_large`, `timeout`, `queue_timeout`, `cancelled`, `worker_lost`, `sandbox_lost`, `access_revoked`, `output_quota_exceeded`, `staging_capacity_exceeded`, `simulator_unavailable`, `tool_disabled`, `internal`.

  Inaccessible resources return `not_found`, so existence isn't leaked.
- **Bounded results.** Content returned to the model never exceeds `TOOL_RESULT_MAX_BYTES` (default 64 KiB [P]) (AR-3.7). Larger content is paged or summarised with a continuation.
- **References, not storage details.** Files are referred to by `file_id`, `version_id`, `path` and `version`. Storage keys and storage state never appear (AC-08).
- **Lineage.** Each tool records the edges listed under it in the [data model](../architecture/data-model.md#7-lineage-adr-020).

| Tool | Version | Kind | Permission | `replay` | Timeout |
|---|---|---|---|---|---|
| `list_files` | 1.0.0 | read | read | `safe` | 10 s |
| `read_file` | 1.0.0 | read | read | `safe` | 30 s |
| `write_file` | 1.0.0 | write | edit (own workbench only) | `never` | 30 s |
| `search_files` | 1.0.0 | read | read | `safe` | 10 s |
| **`run_python`** | 1.0.0 | **synchronous-await over an async job** | edit (own workbench); read on inputs | `never` | `tool_timeout` (below) |
| `run_simulation` | 1.0.0 | async submit | edit; read on inputs | `never` | 30 s (submit only) |
| `get_simulation_status` | 1.0.0 | read | read | `safe` | 10 s |
| `get_simulation_results` | 1.0.0 | read | read | `safe` | 30 s |

## list_files

- **Input:** `{ path?: string = "/", include_shared?: boolean = false, cursor?: string, limit?: 1..200 = 100 }`
- **Output:** `{ entries: [{ kind: "file"|"folder", path, file_id?, folder_id?, latest_version?, size?, media_type?, shared_from?: "redacted"|null }], next_cursor? }`
- Shared entries come only from active grants (PR-5.9): with `include_shared`, the folders and files granted to this workbench or the user follow this workbench's entries, with their path in the owning workbench and `shared_from: "redacted"` (the source workbench is never named), at `path` "/" only. A shared workbench root folder is advertised as `/shared/<grant id>` (it can't be "/", which is this workbench's root). With `include_shared`, a `path` at or below a shared folder's advertised path lists what every grant covering it gives there, merged (overlapping grants, for example `/data` from one workbench and `/data/sub` from another, never hide each other's children), plus any shared folder advertised directly below it, all marked the same way and at advertised paths, never this workbench's folder of the same name; list without `include_shared` for that one. Read shared files by `file_id`. Deleted entries are excluded.

## read_file

- **Input:** `{ file_id?: uuid, path?: string, version?: integer, offset?: integer >= 0, max_bytes?: 1..65536 }`. Exactly one of `file_id` or `path` is required. If `version` is omitted, the latest version is used. A path is always in this workbench; a shared file (an active grant to this workbench or the user) is read by `file_id`, otherwise another workbench's file is `not_found`.
- **Output:** `{ file_id, version_id, version, media_type, size, sha256, offset, content (UTF-8 text, or for binaries a summary such as "PNG 800×600"), truncated: boolean, next_offset? }`
- **Lineage:** agent_run `used` file_version.

## write_file

- **Input:** `{ path: string, content: string (UTF-8, ≤ WRITE_FILE_MAX_BYTES, default 1 MiB [P]), expected_version?: integer }`
- **Behaviour:** Creates missing folders. Creates the file, or a new version of it. If `expected_version` is given and stale, it fails with `version_conflict`; otherwise it never conflicts (data-model §5). Writing into a shared (granted) resource is rejected with `forbidden` (ADR-009).
- **Output:** `{ file_id, version_id, version, path }`
- **Lineage:** file_version `generated_by` agent_run, plus `derived_from` every version this run has read so far (AR-10.3 [P]).

## search_files

- **Input:** `{ query: string (1..200), include_shared?: boolean = false, limit?: 1..100 = 20 }`
- **Output:** `{ matches: [{ path, file_id, latest_version, media_type, shared_from?: "redacted" }] }`. Matches name and path only (PR-5.8). With `include_shared`, also up to `limit` of the files shared with this workbench or the user (granted files and everything below a granted folder), matched on their path in the owning workbench; each scope is capped on its own.

## run_python

This is the core MVP analysis capability (owner decision C, ADR-015).

**Shape.** From the agent's point of view it's one synchronous call. Internally it runs as a `python_execution` **Job**, executed by the job-worker through the Sandbox Manager in the CPU sandbox (ADR-016). A future asynchronous variant (`submit_python` / `get_python_status` / `get_python_results`) can be added **without changing the job model**, because job and execution records already exist and are exposed by the platform API (`GET /jobs/{id}`, `GET /python-executions/{id}`). It isn't part of the MVP.

**Input:**

```json
{
  "code": "string, UTF-8, <= 64 KiB",
  "inputs": [ { "version_id": "uuid", "as": "data.csv" } ],
  "output_folder": "string path, optional; default /analysis/runs/{yyyy-mm-dd}-{short-execution-id}/",
  "timeout_s": "integer, optional; 1..PYTHON_MAX_JOB_TIMEOUT_S, default PYTHON_DEFAULT_JOB_TIMEOUT_S"
}
```

**Input constraints:**
- `inputs`: at most 20 items, total ≤ 256 MiB [P].
- `as` must match `[A-Za-z0-9._-]{1,128}` and be unique.
- Every input must be a **version ID**. Paths aren't accepted, which keeps inputs immutable (consistent with PR-7.2).
- `output_folder` must be in the caller's own workbench and must not be a shared resource.

**Sandbox view:**
- `/input/<as>`: read-only inputs.
- `/input/.platform/main.py`: the code.
- `/output/`: writable, with a quota.
- `/work` and `/tmp`: scratch space.
- The working directory is `/work`.

**Execution steps:**
1. Validate the input schema. Authorise each input (read) and `output_folder` (edit). Create a `tool_executions` row.
2. Create the job (`python_execution`, idempotency key = `tool_call_id`) and a `sandbox_executions` row recording `code_text`, `code_sha256` and the limits.
3. **Wait** for the job's terminal state. The wait uses a Redis notification, falls back to polling the DB every 1 s, and is bounded by `tool_timeout`.
4. The job-worker:
   - re-authorises the inputs (an input revoked since the call fails with `access_revoked`),
   - stages the bundle through the Sandbox Manager,
   - collects and validates the outputs, and
   - commits outputs, the log, lineage and the terminal status in one transaction (data-model §9).
5. Return the result.

**Timeouts** (all configurable; the defaults are [P]):

| Name | Default | Meaning |
|---|---|---|
| `PYTHON_DEFAULT_JOB_TIMEOUT_S` | 120 s | Wall-clock limit for the Python process. Enforced by the Sandbox Manager, which kills the container. |
| `PYTHON_MAX_JOB_TIMEOUT_S` | 600 s | The upper bound a call (or a workbench snapshot's `limits.python.job_timeout_s`) may request |
| `PYTHON_QUEUE_WAIT_BUDGET_S` | 120 s | The longest the job may stay `queued`. When exceeded, the job is cancelled and the tool returns `queue_timeout`. |
| `PYTHON_COLLECTION_MARGIN_S` | 60 s | Time allowed for staging, collection, validation and commit |
| **`tool_timeout`** | = queue budget + job timeout + collection margin | **Always strictly greater than the job timeout**, so the tool returns because the job reached a terminal state, never because the tool gave up first. If `tool_timeout` is ever reached, it's an internal fault: the tool requests job cancellation and returns `internal`. |

**Cancellation:**
- When the run's `AbortSignal` fires (user cancel, ADR-022), the tool sets `jobs.cancel_requested_at` and publishes `job-control:{job_id}`.
- The job-worker calls the Sandbox Manager's cancel endpoint, and the job ends as `cancelled`. **No outputs are committed**; the log is committed with a "cancelled" marker.
- The tool waits up to `PYTHON_CANCEL_GRACE_S` (10 s [P]) for the terminal state, then returns `cancelled`.

**Resource limits (Compose defaults [P]):** 2 vCPU, 4 GiB memory (swap 0), 256 PIDs, 1 GiB `/work` + `/tmp`, 512 MiB output quota, ≤ 50 output files, ≤ 100 MiB per file. At most 2 concurrent executions per workbench, and a configurable platform-wide maximum.

**Output (success, or a failure with an exit code):**

```json
{
  "execution_id": "uuid",
  "job_id": "uuid",
  "status": "succeeded | failed | cancelled",
  "failure_code": "null | nonzero_exit | timeout | oom | output_quota_exceeded | cancelled | sandbox_lost | worker_lost | access_revoked | queue_timeout",
  "exit_code": 0,
  "duration_ms": 8421,
  "stdout_tail": "<= 8 KiB",
  "stderr_tail": "<= 8 KiB",
  "outputs": [ { "path": "/analysis/runs/…/summary.csv", "file_id": "uuid", "version_id": "uuid", "media_type": "text/csv", "size": 1234 } ],
  "rejected_outputs": [ { "name": "x.exe", "reason": "extension_not_allowed" } ],
  "log": { "file_id": "uuid", "version_id": "uuid" },
  "environment": { "image_digest": "sha256:…", "python_version": "3.12.x", "package_manifest_sha256": "…" }
}
```

A non-zero exit returns `status: failed`, with outputs committed if the run produced any valid ones [P].

**Output validation** follows [security-boundaries §4.3](../architecture/security-boundaries.md#43-output-validation-outside-the-sandbox). Allowed outputs: `csv tsv txt md json png jpg jpeg svg html pdf`.

**Lineage:**
- tool_execution `invoked` sandbox_execution
- sandbox_execution `used` each input file_version
- each output and log file_version `generated_by` sandbox_execution

The sandbox execution node carries `code_sha256`, `image_digest`, `python_version`, `package_manifest_sha256`, `limits` and `job_id`.

**Environment.** The sandbox image holds a fixed, versioned set of scientific Python packages (the contents are open decision D-04). The package manifest is baked into the image, and its SHA-256 is recorded on each execution. There's no network, so nothing can be installed at runtime.

## run_simulation

- **Input:** `{ inputs: [{ version_id: uuid, name: string }], parameters: object (validated against the simulator's parameter schema from GET /v1/capabilities), label?: string }`
- **Behaviour:** Creates a `simulation` job and returns immediately. Asynchronous by design (owner decision E). Inputs are exact versions of this workbench's files, or of files shared with it or the user through an active grant (PR-9.4), pinned with their SHA-256 (any other workbench's version is `not_found`). The job-worker re-authorises each input when the job starts; one whose grant was revoked fails the job with category `access_revoked` (PR-9.7). The schema and accepted input names come from the capabilities the job-worker last reported (`simulator_unavailable` until it has; ticket 22). Outputs go to `/simulations/<simulation_id>/`. A run whose cancellation was requested submits nothing (`run_terminal`).
- **Output:** `{ simulation_id, job_id, status: "queued" }`
- **Lineage:** tool_execution `invoked` simulation_run; simulation_run `used` inputs.

## get_simulation_status

- **Input:** `{ simulation_id: uuid }`
- **Output:** `{ simulation_id, status: queued|running|succeeded|failed|cancelled, progress?: 0..1, simulator_version?, error?: { category, code, message }, cancel_status?: pending|accepted|rejected }`. `error` only when failed (for example `simulator_failure`/`solver_diverged`, `timeout`/`timeout`, `infrastructure`/`job_lost`).

## get_simulation_results

- **Input:** `{ simulation_id: uuid }`
- **Output:** `{ simulation_id, simulator_version, outputs: [{ path, file_id, version_id, version, media_type, size, sha256 }] }`. Returns `validation_failed` if the simulation hasn't succeeded.
- **Lineage:** each output file_version `generated_by` simulation_run (recorded at commit time by the job-worker).

## Library-defined tools (ADR-023)

These are data, not code. Each one becomes a pi-agent-core `AgentTool` whose `name`, `description` and input schema come from its `tool_definitions` row, and whose handler is one of two platform dispatchers. All the [common rules](#common-rules) apply.

### `preset` tools

- **Definition:** `{ base_tool: { tool_id, version }, fixed_arguments: object, input_schema }`. The base must be a `builtin` tool. `input_schema` must be a subset of the base schema with the fixed properties removed.
- **Over `run_simulation`:** fixed `parameters` must satisfy the simulator's parameter schema (`Capabilities.parameters_schema` from `GET /v1/capabilities`, as the job-worker last recorded it) when the preset is registered, else `config_invalid`; with no recorded schema the preset is refused. Submission validates the merged parameters again (ticket 34).
- **Call:**
  1. validate the arguments against the preset's `input_schema`,
  2. merge `fixed_arguments` over them (fixed values win),
  3. validate the result against the base tool's schema, and
  4. invoke the base handler, with the base tool's permission, authorisation, timeout and `replay` rule.
- **Record:** the `tool_executions` row carries the preset's `tool_id` and version, and its `input` holds the merged arguments.
- **Output and lineage:** exactly the base tool's.

### `script` tools

- **Definition:** `{ code_text (UTF-8, <= 64 KiB), input_schema, timeout_s? }`. In `input_schema`, a property marked `"x-platform-file": true` takes a file **version ID**.
  - `input_schema` is a closed object (`additionalProperties: false`) in JSON Schema 2020-12; the file marker is allowed only on a top-level `type: "string"` property whose name is a valid mount name (`[A-Za-z0-9._-]{1,128}`, not `.`, `..` or `.platform`), at most 20. Anything else is `config_invalid` at registration (ticket 36).
  - `timeout_s` is the job's wall-clock limit (at most `PYTHON_MAX_JOB_TIMEOUT_S`); without it, the snapshot's `limits.python.job_timeout_s`, else the default. The output folder is always the default one.
  - `pattern`, `patternProperties`, `contains`, `minContains`, `maxContains`, `$async`, `$ref`/`$dynamicRef`, anchors, `$defs` and `definitions` are refused (no author regular expression is evaluated, validation is synchronous, and subschemas are written in place); `$id` and `$schema` are ignored. Only an argument object's own properties count.
  - The model sees the schema with the marker replaced by a description note. The arguments are validated by the dispatcher after the access check, without coercion, and must be at most 64 KiB as JSON.
- **Call:** runs as a `python_execution` job through the same steps as [`run_python`](#run_python):
  - the validated arguments are staged as `/input/.platform/args.json` (read-only, next to the code; `.platform` is reserved, so no input can take that name);
  - each file property is authorised (read) and staged as `/input/<property name>`;
  - the executed `main.py` is always the definition's `code_text`; the model's arguments reach only `args.json` and the file inputs they name. What the script's own code does with an argument is the author's choice: if it interprets an argument as code, enabling the script lets the model supply that code, so an owner should review a script before enabling it;
  - limits, queue budget, concurrency caps, cancellation, output validation and commit are `run_python`'s.
- **Output:** the `run_python` output shape.
- **Lineage:** as for `run_python`. The `sandbox_executions` row records the script tool's `tool_id` and `tool_version`, and `code_sha256` equals the definition's.
- **Availability:** needs Python execution enabled on the platform. It doesn't need `run_python` enabled in the snapshot.

| Kind | Permission | `replay` | Timeout |
|---|---|---|---|
| `preset` | The base tool's | The base tool's | The base tool's |
| `script` | edit (own workbench); read on file arguments | `never` | `tool_timeout`, as for `run_python` |
