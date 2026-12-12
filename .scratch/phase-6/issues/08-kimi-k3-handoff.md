# 08: Handoff document for Kimi K3

**What to build:** A handoff document for **Kimi K3**, the coding agent that continues this work inside the company (Product Owner, 2026-12-13). After the repository moves into company Git, Kimi K3 takes over tickets 04–07 and MVP ticket 39. The document must let it start without this repository's chat history. The model is `docs/integrations/punderfill-adapter-handoff.md`.

**Blocked by:** 01, 02, 03

**Status:** ready-for-agent

- [ ] `docs/integrations/company-agent-handoff.md`, written for an agent that knows nothing of this project:
  - **Where things are:** `AGENTS.md`, `docs/conventions.md`, `.scratch/mvp/handoff.md`, the ticket folders and their `Status:` lines, the ADRs, `.trail/learnings/` (useful as plain Markdown even without the `trail` tool), and the deploy guide (03).
  - **Its tickets, in order:** 06 first, because RA-01 expires on real data; then 07, 39 and 04; and 05 whenever the company answers. For each: what is already decided, what is open, what to read first, which suite proves it is done (AC-13 for 06, AC-14 for 07).
  - **Working rules:** one ticket per branch and PR (version-control.md › Moving into the company); a person reviews and merges; run the named suites before a PR; never commit secrets, real punderfill responses or S3 paths (ADR-024).
  - **What it must not do:** change a production cluster directly (no `kubectl` or `helm` against production; deploys go through CI after review); approve its own security decision (06 needs IT sign-off); turn on dev auth outside local/ci; weaken a sandbox guarantee to make a test pass.
- [ ] Check which instruction file Kimi K3's agent reads at start (for example `AGENTS.md`) and make sure it leads to this document.
- [ ] `.scratch/mvp/handoff.md` points to this document.

## Comments
