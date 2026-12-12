# 26: Sandbox Manager and CPU sandbox security under RA-01

**What to build:** A dedicated, credential-less Sandbox Manager runs Python in ephemeral, no-network, least-privilege CPU sandboxes with enforced limits, staging inputs and collecting outputs without any sandbox network (ADR-016, RA-01 controls C1 to C7, AC-13).

**Blocked by:** 22 Simulation end to end, 23 Phase 5 prerequisites

**Status:** done

- [x] Spike S-3 settles the mount and output-quota mechanism on the Compose runtime
- [x] Only the Sandbox Manager holds the runtime socket, and it holds no DB, S3, Redis, LLM or application credentials
- [x] Adversarial fixtures can't reach any network, host path, socket or secret; root filesystem writes fail; symlink, hard-link and device outputs are rejected
- [x] Fork bomb, memory hog, CPU spin, output fill and timeout fixtures end with the right failure codes without affecting the host
- [x] No container or staging directory remains after success, failure, timeout or cancel
- [x] The RA-01 register is reviewed and updated

## Comments

**2026-12-02 (from ticket 23, D-03):** the limits are decided as the listed defaults, but the Product Owner expects to retune them for the company Kubernetes cluster. Read every limit (CPU, memory, PIDs, scratch size, output quota and file count, per-file size, per-workbench and platform-wide concurrency) from configuration with these defaults, not from constants, and list the variables in `docs/architecture/deployment.md`.

**2026-12-06 (orchestrator): done after three review rounds.** Worker (Claude) implemented; a separate testing agent ran every suite; Codex `gpt-6.2-astra` reviewed read-only each round.

**What was built:** `apps/sandbox-manager` (a credential-less Node service; the only holder of the Docker socket; bearer token checked against its SHA-256 verifier; contract `docs/api/sandbox-manager.openapi.yaml`) and `apps/sandbox-image` (Python 3.13 with numpy, pandas, scipy, matplotlib, openpyxl, scikit-learn pinned; package manifest hashed). Spike S-3: inputs staged on a named volume and mounted read-only at `/input` by sub-path (Engine API ≥ 1.45); outputs on a per-execution tmpfs volume sized to the quota, held by a locked-down keeper and read through the engine; collection charges logical bytes (sparse files at full length), counts every regular file, and has its own deadline. Sandboxes: no network, UID 65534, all capabilities dropped, no-new-privileges, seccomp, read-only root, D-03 limits, all from configuration (`SANDBOX_*`/`PYTHON_*`, forwarded by Compose, listed in `deployment.md`). Engine calls have a request timeout; deadlines start before `start`; kills and removals retry until confirmed; cleanup sweeps by execution and instance labels; staging dirs are exclusive with an owner marker; a restarted manager kills its previous sandboxes first; finished results are capped in aggregate (`SANDBOX_STAGING_MAX_BYTES`). C3 is an environment allowlist. Status carries `terminal`; cancel is accepted until then. `.github/workflows/sandbox-security.yml` brings up postgres, redis, s3, mock-simulator and api and runs the suite with `SANDBOX_TESTS_REQUIRED=1`; without a runtime and without that flag the suite skips with a reason.

**Evidence (final run, 2026-12-06, scratch copy, AC power):** typecheck and lint pass; `npm test`: api 610 / 2 skipped (live model), mock-api 71/71, sandbox-manager 65/65, web 60/60, agent-runtime 38/38; sandbox suite with `SANDBOX_TESTS_REQUIRED=1` 65/65 in 34.9 s (fork bomb, memory hog, CPU spin, sleep past deadline, output fill, sparse file, exact fill, 51 files, nonzero exit, two-execution isolation, crash recovery, adversarial probe); skip path exits 0 with the reason, required path exits 1; Compose smoke (default limits): Python 3.13.18, all six packages import, csv/png/xlsx collected, 401 without token, no leftovers after `down -v`; `docker compose config`: socket only in `sandbox-manager`, no credentials in its env; the workflow's `up --wait` of postgres, redis, s3, mock-simulator, api passes locally (ports overridden) and the suite against it passes 65/65 with 15 real service addresses probed, all unreachable; API suite on S3 610/2 skipped; mock E2E 161/161; real E2E 88/88; AC-14 11/11. `trail check`: 9 word-match false positives (one in this ticket, `compose.yaml:165` comment), diff over 400 KB so not every new file was checked.

**RA-01:** reviewed and updated (security-boundaries.md › Review log, 2026-12-03, after review round 3): status unchanged; C1–C6 met locally; **C7 pending** a CI pass (GitHub workflow and the company's Azure CI, R-22); C8 Phase 6 gate.

**Review rounds:** round 1: 14 findings (output byte budget, crash deadline, kill retry, confirmed cleanup, staging ownership, default token, cancel races, file count, staging cap, env allowlist, Compose knobs, terminal flag, real service probes, RA-01 wording). Round 2: bounded engine calls, failed-collection accounting, ambiguous creates, recovery order, exclusive staging, cancel until terminal, CI services, hard links in either order. Round 3: Codex confirmed those fixed except the residual gaps below; no sandbox escape or secret exposure found in any round.

**Decisions taken here (orchestrator, within the docs):** platform-wide cap `PYTHON_MAX_CONCURRENT_EXECUTIONS=4` (provisional); nofile 1024, `/dev/shm` 64 MiB, log cap 1 MiB, result TTL 900 s, collection timeout 60 s, engine timeout 30 s; staging cap 16 executions' worth (~12 GiB); depth = 4 path segments; killed runs keep logs, no outputs; too many files = `output_quota_exceeded`; manager answers 429 at the per-workbench cap (27 should queue instead); Compose default token pair refused outside local/ci, like `SIMULATOR_TOKEN`; keeper limits, inode formula, 256 MiB headroom, deadline grace and retry backoff are documented fixed internals.

**Known limits:**
- Robustness gaps that need a misbehaving engine, carried to ticket 28: a `wait` response that never arrives holds the slot until the manager restarts; a delayed `start` response can let a job run up to 30 s past its deadline; a create that times out before the resource appears is caught by a later janitor pass, not at terminal time; a cleanup attempt that outlives its retry timeout could touch a later execution reusing the same ID (the job-worker never reuses one). Also: two concurrent DELETEs can both pass the identity check before the recursive remove; a crash between temp `mkdir` and the marker leaves an unmarked `.tmp-*` directory.
- Quota classification for a nonzero exit reads the final free space (ENOSPC then cleanup → `nonzero_exit`).
- One manager per staging volume and engine; a duplicated `SANDBOX_INSTANCE` is unsupported.
- The network probe finds every running stack's addresses, not only the CI one; it asserts at least one, not each named service.
- Image chosen by tag in local/ci (digest required elsewhere; resolved ID recorded). D-05 extension/signature checks are the job-worker's (ticket 27).
- Rebuilding the preview from this `compose.yaml` also starts `sandbox-manager` with the Docker socket.
