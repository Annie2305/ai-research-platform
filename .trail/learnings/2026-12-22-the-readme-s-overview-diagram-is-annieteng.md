---
title: "The README's overview diagram is Mermaid, not the PlantUML one, so it renders on the Git host without a build step"
author: Annieteng
date: 2026-12-22
branch: feat/phase-6-deployment
cost: { minutes: 9, tokens: 56163 }
id: l-a3987a43
scope: repo
status: active
src: agent
touches:
  - README.md
---

## Decided
- The README's one-glance component diagram is a Mermaid flowchart in the README itself, because GitHub and GitLab render Mermaid in Markdown and PlantUML needs a build step. It shows the current Phase 6 shape (LLM gateway, punderfill, sandbox off in production), not the MVP target.
- The README is easy-reading first (what it is, status, where to read, quick start, layout); per-feature notes stay word for word under "Reference".

## Tried and ruled out
- Reusing the Product Owner's PlantUML diagram: it is the November MVP target, uncommitted and theirs; it stays as the detailed view if they commit it.
- Checking the Mermaid syntax locally: the repo has `mermaid` 12.2.0 but no `jsdom`, and importing `mermaid` in Node hung past 2 minutes in this iCloud checkout. Check the render on the PR's rich diff instead.

## Watch out
- Other docs cite README section names (README › Sandbox Manager and AC-13 › What CI needs, › Object storage and packing, › Models and agent configuration, › Mock Simulator contract tests). Keep those headings when restructuring.

In the code: `README.md` › How it fits together; `docs/architecture/platform-components.*` (Product Owner's, uncommitted); `docs/architecture/component-architecture.md` (full view).
