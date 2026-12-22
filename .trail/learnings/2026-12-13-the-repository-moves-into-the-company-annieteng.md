---
title: "The repository moves into the company as full git history, never as a zip, after the outside Phase 6 work is merged without a phase tag"
author: Annieteng
date: 2026-12-13
branch: feat/phase-6-deployment
cost: { minutes: 1, tokens: 1612 }
id: l-af743247
scope: repo
status: active
src: agent
touches:
  - docs/architecture/deploy-guide.md
  - docs/agents/version-control.md
  - docs/integrations/company-agent-handoff.md
  - AGENTS.md
---

## Decided
- The Phase 6 work done outside the company (chart, deploy guide, outage fixes, Kimi K3 handoff) is merged into `main` by PR before the move, because the company agent starts from `main` and `AGENTS.md` on `main` must point it to its handoff. Phase 6 has not exited (gates G1–G11 need tickets 04–07 and MVP 39 inside the company), so that merge gets no `phase-6` tag; `main` gets `v0.1.0-pre-company` instead.
- The move carries the full history: `git clone --mirror` and a push of branches and tags, or `git bundle create arp.bundle --all` when the company network can't reach the current host. Docs and tickets cite commit hashes, so history must survive.
- Kimi Code CLI loads `AGENTS.md` from the project root at start, so the one-line pointer there is how the company agent finds its handoff. Which harness the company actually runs is unknown, so the handoff tells the agent to check.

## Tried and ruled out
- Zipping the folder: it drops the history (every cited hash breaks) and sweeps in untracked local files the git route never ships, including the ignored API key file, `node_modules` and agent settings.
- `git push --mirror` to the company remote: it also pushes the old host's `refs/pull/*`, which company remotes often refuse.

## Watch out
- When iCloud evicts objects under `.git/objects`, every git command in this checkout hangs. Ticket 08 was committed from a fresh clone outside iCloud with only its files copied in; afterwards the checkout caught up with `git fetch` and `git reset --mixed origin/<branch>`, after checking the local files matched the pushed commit byte for byte.
- Merge phase PRs with a merge commit, never squash, for the same cited-hash reason.

In the code: `docs/architecture/deploy-guide.md` › Moving the repository into company Git; `docs/agents/version-control.md` › Moving into the company and › Tags; `AGENTS.md` line 7; `docs/integrations/company-agent-handoff.md`.
