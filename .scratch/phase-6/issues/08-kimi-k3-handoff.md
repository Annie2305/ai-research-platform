# 08: Handoff document for Kimi K3

**What to build:** A handoff document for **Kimi K3**, the coding agent that continues this work inside the company (Product Owner, 2026-12-13). After the repository moves into company Git, Kimi K3 takes over tickets 04–07 and MVP ticket 39. The document must let it start without this repository's chat history. The model is `docs/integrations/punderfill-adapter-handoff.md`.

**Blocked by:** 01, 02, 03

**Status:** done

- [x] `docs/integrations/company-agent-handoff.md`, written for an agent that knows nothing of this project:
  - **Where things are:** `AGENTS.md`, `docs/conventions.md`, `.scratch/mvp/handoff.md`, the ticket folders and their `Status:` lines, the ADRs, `.trail/learnings/` (useful as plain Markdown even without the `trail` tool), and the deploy guide (03).
  - **Its tickets, in order:** 06 first, because RA-01 expires on real data; then 07, 39 and 04; and 05 whenever the company answers. For each: what is already decided, what is open, what to read first, which suite proves it is done (AC-13 for 06, AC-14 for 07).
  - **Working rules:** one ticket per branch and PR (version-control.md › Moving into the company); a person reviews and merges; run the named suites before a PR; never commit secrets, real punderfill responses or S3 paths (ADR-024).
  - **What it must not do:** change a production cluster directly (no `kubectl` or `helm` against production; deploys go through CI after review); approve its own security decision (06 needs IT sign-off); turn on dev auth outside local/ci; weaken a sandbox guarantee to make a test pass.
- [x] Check which instruction file Kimi K3's agent reads at start (for example `AGENTS.md`) and make sure it leads to this document.
- [x] `.scratch/mvp/handoff.md` points to this document.

## Comments

- **2026-12-13, Product Owner:** start 08 now. Two company questions go in the document marked **pending company IT confirmation** (待公司 IT 確認):
  - **Ingress controller:** not chosen yet; the Product Owner will ask company IT. Don't use ingress-nginx (archived). Whatever is chosen must meet the deploy guide's compatibility conditions: 64 MiB uploads, no buffering of uploads or SSE, long enough timeouts, and access logs that don't keep tokens.
  - **Database TLS from an internal CA:** no chart change now. If the company database's certificate is issued by an internal CA, Kimi K3 adds an optional CA-file mount to the chart once it has the company root certificate.
- **2026-12-13, Product Owner:** audit findings 3 and 4 are ticketed as 11 and 12 for a later cleanup, not this queue.
- **2026-12-13, finished (orchestrator).** `docs/integrations/company-agent-handoff.md` (worker), the `AGENTS.md` pointer, and the `.scratch/mvp/handoff.md` pointer (added by the orchestrator in the handoff rewrite).
  - **Startup file:** Kimi Code CLI (Moonshot AI) loads `AGENTS.md` (and `.kimi/AGENTS.md`) from the project root down to the working directory: `load_agents_md` in `MoonshotAI/kimi-cli` `src/kimi_cli/soul/agent.py`, its test `tests/core/test_load_agents_md.py`, and `docs/en/customization/agents.md` (`${KIMI_AGENTS_MD}`, up to 32 KiB; `AGENTS.md` is about 3 KB). The help pages on kimi.com render with JavaScript and could not be read. **Known limit:** which harness the company runs Kimi K3 in is not known; the document says to check that harness's instruction file and point it here.
  - **Testing agent:** all 9 relative links and every backticked repo path resolve; every cited section, npm script, workspace, env var, Helm key, AC, gate, ADR and decision exists and matches; no secrets, hostnames, S3 paths or vendor data (grep). `trail check` could not run: the checkout's `.git/objects` were partly evicted by iCloud and every git command hung (see below).
  - **Review round 1 (Codex + testing agent + orchestrator), fixed:** 06's proof must run on the IT-approved runtime (the suites target Docker today); 06 lists the G1/RA-01 closure conditions (Kubernetes no-network staging, no host-root-equivalent capability, IT sign-off, RA-01 Closed); ticket Comments get decisions and references, never bucket names, paths, hosts or credentials; 07 needs the operator's confirmation of punderfill's own ingress and working bucket access; 04 separates shape A and B and needs a test of the chosen boundary (`test:e2e:real` forces dev auth); AC-17 cited to `grants.test.ts`, `python.test.ts`, `content.test.ts`; the ticket order is kept (only 05 floats); an agent opens a PR only when asked; per-image build args; the test-isolation gotchas apply anywhere; the startup-file evidence.
  - **Review round 2 (Codex) → round 3 (orchestrator), fixed:** only the Product Owner merges (unless they record a hand-over in the document); review fixes are amended into the ticket commit (`--force-with-lease` on the agent's own ticket branch), matching version-control.md › Commits; 05's AC-13 pass names the configured Compose runtime (G2), so a production-runtime run alone doesn't meet it.
  - **Open for the Product Owner (not decided here):** the deploy guide says RA-01's acceptance expired when Phase 6 deployment work started, while the security-boundaries review log still reads "accepted, conditional". The document quotes the expiry rule and requires `PYTHON_EXECUTION_ENABLED: "false"`; the risk owner should record the status in the review log.
  - **Commit made from a fresh clone:** iCloud had evicted about 3,800 objects in this checkout's `.git/objects`, so git commands hung. The commit was made in a clone outside iCloud with only this ticket's files copied in, and pushed from there; the checkout catches up with `git fetch` and `git reset --mixed origin/feat/phase-6-deployment` once git responds.
