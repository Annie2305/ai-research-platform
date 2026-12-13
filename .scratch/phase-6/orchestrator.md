# Orchestrator brief: Phase 6

Set up by the Product Owner on 2026-12-13. Same roles and review loop as the MVP orchestrator (`.scratch/mvp/orchestrator.md`, "Per ticket" and "Stop and ask"). Follow that file for the procedure. This file only gives what differs for Phase 6.

You are the **orchestrator**. You don't write feature code. Per ticket: a fresh Claude **worker** sub-agent implements it; a separate Claude **testing** sub-agent runs every check and edits no files; Codex `gpt-6.2-astra` reviews read-only; you judge, commit, push and report. At most three review rounds; only major findings go back to the worker.

Read first: `AGENTS.md`, `.scratch/mvp/handoff.md`, `docs/conventions.md`, `.scratch/phase-6/tickets.md`, `docs/architecture/deployment.md`, then each ticket when its turn comes.

## What differs from the MVP brief

- **Branch:** `feat/phase-6-deployment`, in this checkout (`~/Desktop/ai-research-platform`). Push it after each ticket. Never push `main`, never open or merge a PR without being asked.
- **Tickets:** `.scratch/phase-6/issues/NN-*.md` (`**Status:**` line). Keep the table in `.scratch/phase-6/tickets.md` in step with them.
- **Worker prompt:** the MVP one, with the branch above and the ticket path `.scratch/phase-6/issues/<NN>-*.md`.
- **Codex prompt:** the MVP one, with the ticket path above, plus `docs/architecture/deployment.md` and `docs/architecture/security-boundaries.md` to read.
- **Checks for chart tickets (01, 02):** besides `npm run typecheck`, `npm run lint` and `npm test` (only if application code changed), the testing agent runs the ticket's own evidence: `helm lint`, `helm template`, the kind script from a fresh cluster, and every command named in the ticket's last checkbox. It deletes the kind cluster and any images it built when done.
- **Product Owner answers are recorded in the ticket's Comments**, as in Phase 5.

## Queue

| # | Ticket | Notes |
|---|---|---|
| 1 | `01-helm-chart-local-kind.md` | **Done** (2026-12-13). Three review rounds plus a micro-fix. |
| 2 | `02-ingress-two-origins-networkpolicy.md` | **Done** (2026-12-13). One round; Codex unavailable (usage limit), orchestrator reviewed. Then a `/ponytail-audit` of the codebase (Product Owner, 2026-12-13). |
| 3 | `09-database-outage-503.md` | **Done** (2026-12-13). Audit finding 2. Three rounds (Codex ×2, orchestrator round 3). |
| 4 | `10-proxy-early-upload-refusal.md` | **Done** (2026-12-13). Audit finding 1. Three rounds (Codex ×2, worker round 3 checked by the orchestrator). |
| 5 | `03-deployment-guide.md` | **Done** (2026-12-13). Three rounds (Codex ×2, kind runs ×3). |
| 6 | `08-kimi-k3-handoff.md` | **Done** (2026-12-13). Three rounds (Codex ×2, orchestrator round 3). Committed from a clone outside iCloud (git hung on evicted objects). |
| — | 11, 12 | Audit findings 3 and 4; later cleanup, not this queue (Product Owner, 2026-12-13). |
| — | 04–07 | `needs-info`; not for this queue. |

## Before ticket 01

- **Tools:** kind 0.33.0, helm 4.3.3 and kubectl 1.37.4 were installed with Homebrew on 2026-12-13 (Product Owner approved). Before that this Mac had Docker (Colima, running) and `codex`, but no `kind`, `helm` or `kubectl`. Installing them (for example `brew install kind helm kubectl`) changes the Product Owner's machine: ask first, with your recommendation.
- **Colima size:** a kind cluster with PostgreSQL, Redis, an S3 store and four platform deployments may not fit in 2 CPUs / 4 GiB. If it doesn't, ask before resizing Colima, because that restarts it.
- **The `node_modules` and some `.git/objects` in this checkout are iCloud-evicted** (handoff › Last verification): run test suites in a scratch copy with its own `npm ci`.
- Files you didn't write (`.gitignore` edits, `docs/architecture/platform-components.*`, `.claude/`, `skills-lock.json`, `.scratch/ui-healthcheck/artifacts/`) belong to someone else. Never commit them.
