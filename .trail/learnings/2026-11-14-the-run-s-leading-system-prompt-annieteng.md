---
title: "The run's leading system prompt is rebuilt per run, never stored in the transcript"
author: Annieteng
date: 2026-11-14
branch: feat/phase-2-backend
cost: { minutes: 23, tokens: 32250 }
id: l-84872e22
scope: repo
status: active
src: agent
touches:
  - ".scratch/mvp/issues/09-backend-walking-skeleton.md"
  - apps/api/Dockerfile
  - compose.yaml
  - apps/web/components/chat/chat-panel.tsx
  - apps/web/lib/api.ts
  - apps/web/next.config.ts
  - playwright.config.ts
  - playwright.real-backend.config.ts
  - tests/e2e/chat-real.spec.ts
  - apps/api/migrations/0002_sessions_transcripts_runs.sql
---

## Decided
Pi puts a leading `role: "system"` message (prompt plus tool declarations) into `agent.state.messages`, and a stored leading system message would override the next run's prompt. The transcript store does not persist it: every run rebuilds it from that run's configuration, and `runAgentTurn` refuses a transcript that starts with a system message. Later system messages Pi emits (tool-change declarations) are stored as `entry_kind = system` and left out of the transcript API, so the contract stays at 0.4.2. The API (not the worker) writes the user entry when it creates the queued run; the worker calls `agent.continue()`.

## Tried and ruled out
- Persisting the leading system message and appending a new one when the prompt changes: works, but makes ticket 13's config changes order-sensitive and needs `system` in the contract enum.
- Letting the worker write the user entry at run start (the original §6.2 plan): Redis would hold the only copy of the message until a worker picks it up, and the UI couldn't show it right away.

## Watch out
- `turn_index` counts Pi turns per session; the run's user entry shares the first turn's index.
- jsonb rejects `\u0000` and unpaired surrogates; the store replaces them with U+FFFD (also in `text` columns: a session title from a message with NUL used to fail with "invalid byte sequence").
- SSE tail: from the terminal event's own cursor the relay only notices the end after one 5 s XREAD block.

In the code: `packages/agent-runtime/src/run-turn.ts`, `apps/api/src/chat/transcript-store.ts`, `apps/api/src/chat/chat.ts` (`sendMessage`), `apps/api/src/db/jsonb.ts`; test with `npx vitest run test/agent-runner.test.ts` in `apps/api`.
