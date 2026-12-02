# 23: Phase 5 prerequisites: R-22 CI runtime, decisions D-03, D-04, D-05

**What to build:** Before sandbox work starts, the Product Owner settles: whether the CI environment provides a container runtime for sandbox tests (R-22); Python limits and timeouts (D-03); the sandbox image package set and Python version (D-04); and the Python output allowlist and whether valid outputs are kept on a non-zero exit (D-05).

**Blocked by:** None (can start immediately)

**Status:** done

- [x] R-22 resolved: CI platform named and container-runtime availability confirmed, or a dedicated runner designated (in RA-01 scope)
- [x] D-03, D-04 and D-05 recorded in the spec's open-decisions table with dates

## Comments

**2026-12-02 (Product Owner, partial answers):**

- **D-04:** Python **3.13**. The package set is still open; recorded in the spec's open-decisions table.
- **R-22:** CI is on **Azure** today and is expected to move to **GitLab** later. Not resolved yet: still to confirm which Azure service and agent type (Microsoft-hosted or self-hosted) and that it gives sandbox tests a container runtime; the same check is needed again on GitLab (runner executor, Docker-in-Docker or a dedicated runner). The repo's AC-14 suite currently runs on GitHub Actions (`tests/simulator-contract`).
- **D-03, D-05:** not answered yet; the spec's listed defaults stand until then.

**2026-12-02 (Product Owner, follow-up):**

- **D-04 decided:** Python 3.13 with numpy, pandas, scipy, matplotlib, openpyxl and scikit-learn. Spec open-decisions table updated.
- **R-22 resolved (provisionally):** the Product Owner expects the Azure CI agents can run containers. Not yet verified: ticket 26's first CI run of the sandbox tests is the check; if it fails, designate a dedicated runner (RA-01 scope). Re-check runner container support when CI moves to GitLab.
- **Still open:** D-03 (accept the listed defaults?) and D-05 (accept the listed allowlist? keep valid outputs on a non-zero exit?). The second checkbox stays open until both are recorded.

**2026-12-02 (Product Owner, final):**

- **D-03 decided:** the listed defaults. The Product Owner may retune them once the company cluster is known, so ticket 26 must read every limit from configuration (env, as `PYTHON_*` timeouts already are), not constants.
- **D-05 decided:** the listed allowlist; a non-zero exit ends `failed` with valid outputs committed (agent-tools.md › run_python).
- Spec open-decisions table: D-03, D-04 and D-05 closed with today's date. Ticket done.
