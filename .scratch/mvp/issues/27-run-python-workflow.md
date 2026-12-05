# 27: run_python analysis workflow end to end

**What to build:** The agent reads an authorised CSV, writes Python analysis code, runs it with `run_python` in the CPU sandbox, and the CSV, PNG and Markdown outputs become versioned, previewable files with lineage to the code, environment, job, inputs and run (ADR-015, AC-15).

**Blocked by:** 18 Lineage for files and agent runs, 26 Sandbox Manager and CPU sandbox security

**Status:** done

- [x] `run_python` waits for completion from the agent's view while executing as an asynchronous job; tool timeout exceeds job timeout
- [x] Outputs and the log are committed in one transaction to the output folder and appear on the event stream
- [x] The CSV renders as a grid, the PNG via the content origin, and the Markdown sanitised (E2E)
- [x] Lineage from an output returns the Python execution (code hash equal to the transcript's tool-call code, image digest, Python version, package manifest hash, job), inputs with hashes, tool execution, agent run and snapshot
- [x] Authorised users can read the code text from the execution record

## Comments

**2026-12-06 (orchestrator): done after three review rounds plus one targeted concurrency round.** Worker (Claude) implemented; a separate testing agent ran every suite; Codex `gpt-6.2-astra` reviewed read-only in rounds 1–3 (it hit its usage limit on the targeted confirmation, so the orchestrator reviewed that change itself).

**What was built:** `run_python` (builtin, `file.write`, audited `python.execute`) records a `python_execution` job and waits for it (Redis signal + 1 s DB poll; bounded subscribe), capped at queue budget + job timeout + one collection margin + 10 s grace. `apps/api/src/python/`: config (`PYTHON_*`), executions (create/read/cancel/finish), tool, job-worker pass, output checks (allowlist, signatures, UTF-8, normalised paths, reserved `execution-log.txt`), manager client, tar reader. The job-worker steps each job independently under its own fenced lease; code is POSTed at most once (a sent job the manager forgets → `sandbox_lost`); the per-workbench (2) and platform (`PYTHON_MAX_CONCURRENT_EXECUTIONS`, 4) caps are counted and reserved under advisory locks, and staging/collection hold at most the platform cap of bundles in memory; FIFO slot order; inputs are re-read from the run's workbench (grants scope); cancel is re-checked inside the output transaction (only the log, marked CANCELLED); `PYTHON_EXECUTION_ENABLED=false` stops unsent jobs; outputs, log, lineage and terminal status commit in one `Files.writeMany`; events marked `events_published_at` and republished by a later pass if publishing failed. Migration 0018 (`sandbox_executions`, `sandbox_execution_inputs`, `sandbox_execution` provenance kind). `GET /python-executions/{id}` (code_text to workbench members; run/tool-execution IDs only to the run's user) and execution lineage; lineage past the root uses the viewer workbench's grants. Contract 0.4.18 (`execution_failure` category). Compose shares `x-python-env` across api, agent-worker, job-worker and sandbox-manager. The dev model analyses an attached CSV with fixed code writing `summary.csv`, `plot.png`, `report.md`.

**Evidence (final run, 2026-12-06, testing agent, scratch copy, AC power):** typecheck and lint pass; `npm test` (SANDBOX_TESTS_REQUIRED=1): api 662 / 2 skipped (live model), mock-api 74/74, sandbox-manager 66/66, web 63/63, agent-runtime 38/38; `python.test.ts` + `python-sandbox.test.ts` together 3× (41/41, real sandbox each time; 5× on the previous version); compose-topology 6/6; API suite on S3 662 / 2 skipped (bucket polled: 0 → 59 objects); real E2E 90/90 incl. `python-real.spec.ts` against a real Sandbox Manager (CSV grid, PNG via the content origin, hostile Markdown sanitised, lineage, code read), `python-real.spec.ts --repeat-each=3` 3/3; mock E2E 162/162. Earlier in the round: migration 0001–0018 smoke on a fresh DB; no-runtime path skips with a reason and fails with `SANDBOX_TESTS_REQUIRED=1` (API and E2E); AC-14 11/11. `trail check`: word-match false positives only (comments sharing words with old learnings).

**Review rounds:** round 1: double execution after a lost create response, cancel publishing outputs, lineage leak through another workbench's grant, Compose not forwarding Python settings, start deadlines, output paths vs the log, incomplete archives, cap race, events, denial audit; plus test isolation (per-file databases). Round 2: disable switch in the job-worker, lost response near the queue deadline, one timeline, denial marker hidden from callers, log collisions refused up front, missing archive logs, null publish, expiry race, Redis stall, mount names. Round 3: Codex confirmed those; found one blocker — sequential collection let one slow download discard another job's outputs. Targeted round (orchestrator, proceeding on its own recommendation while the Product Owner hadn't answered): independent per-job steps, per-job archive bound, FIFO slots, long-path rejection; orchestrator review added the platform-cap gate and memory semaphore.

**Decisions (orchestrator):** reuse `staging_capacity_exceeded`/`internal` when outputs can't be saved; nonzero exit is a normal tool result, other failures are tool errors with their code; one `python.execute` audit event per call; `execution_failure` category; reserved log name `execution-log.txt`; disabled → unsent jobs end `cancelled` with a log.

**Known limits:**
- The timeline holds in normal operation; if the manager's own collection uses its full 60 s after a slow POST, the total can overrun.
- Multi-process behaviour of the caps relies on the database locks; tested with workers in one process.
- Output events can be delivered twice (republish pass), not a full outbox.
- Duplicated tar reader and mount-name rule between the API and the manager, kept in step by cross-referencing comments.
- Some regression tests don't hit the exact original timing (lost response at expiry, Redis stall in `subscribe`, `.platform` at API admission, missing manifest case).
- AC-16 (c)–(e) and Python interruption in depth are ticket 28; jobs aren't cleaned up when a run ends `worker_lost`.
- Invalid tool arguments are refused by Pi before the tool runs (row records `internal`).

**For the Product Owner — `docs/architecture/data-model.md` edits (your uncommitted file, not changed here):** `sandbox_executions` adds `output_folder`, `stdout_tail`, `stderr_tail`, `events_published_at` (timeout kept in `limits.timeout_s`), failure codes add `queue_timeout`, `staging_capacity_exceeded`, `internal`; `sandbox_execution_inputs.mount_name` may not be `.`, `..` or `.platform`; `jobs` also used for `python_execution` (idempotency key `run_python:<run>:<tool call>`); `file_versions.created_by_kind` adds `sandbox_execution`; §7 lineage redaction: past the root a file version is visible only through a grant reaching it from the viewer workbench or to the user.
