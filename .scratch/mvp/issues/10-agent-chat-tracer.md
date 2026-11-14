# 10: Agent chat tracer bullet

**What to build:** A message sent in the web chat creates a queued agent run, which an agent worker executes with pi-agent-core using the scripted model provider and a mock tool. Events flow through Redis Streams to SSE and the browser. The complete per-turn transcript is persisted, and a reopened session continues from it (ADR-008, ADR-012, ADR-013, AC-03).

**Blocked by:** 09 Backend walking skeleton

**Status:** ready-for-agent

- [x] Only the agent-runtime module imports Pi (enforced by lint); versions pinned exactly
- [x] Sending a message streams tokens and tool events to the browser; closing the browser doesn't cancel the run
- [x] Replay from Last-Event-ID within the retention window has no gaps; an expired cursor returns `cursor_expired` plus persisted state
- [x] The transcript holds every user, assistant (with tool calls) and tool-result message; no per-token rows exist
- [x] Reopening a session and continuing sends a provider-valid history
- [x] Provider attribution comes from required configuration with no implicit default

## Comments

**2026-11-14 (complete, Opus 5.5):** End-to-end chat on the real backend: web → API (PostgreSQL) → BullMQ → agent-worker (pi-agent-core 1.5.2, scripted development model, mock tool) → Redis Stream → SSE → browser.

- **Built:**
  - Migration `0002`: `chat_sessions` (soft delete via `archived_at`), `session_transcript_entries` (append-only trigger: only `provisional → committed | repaired`), the `messages` view, `agent_runs` (partial unique index `agent_runs_one_active_per_session`, `cancel_requested_at`, `lease_until`), `tool_executions`.
  - API routes: list, create, get, rename and delete sessions; transcript (keyset pages); send message (202, queued run plus committed user entry in one transaction, then BullMQ); get run (`AgentRunDetail` with tool executions); run events (SSE).
  - `@arp/agent-runtime`: `runAgentTurn` (Pi events → platform sink; deltas copied as strings; sink failure aborts the run as `internal`), `PlatformTool`, `createDevelopmentModel`.
  - agent-worker (`apps/api/src/agent-worker/`, same image as the API, `npm run worker -w @arp/api`): claims `queued → running`, renews a lease, writes provisional assistant entries, `tool_executions` rows and the turn commit, then the terminal status before the terminal event. Refuses to start (exit 78) without `AGENT_PROVIDER_ATTRIBUTION` or outside `local`/`ci`.
  - SSE relay: Redis Stream entry IDs are the cursors; `Last-Event-ID` must be an entry of the stream, otherwise one `cursor_expired` event carrying `data.run` (the getAgentRun object) and the stream ends. Streams expire `RUN_EVENTS_RETENTION_SECONDS` (default 3600) after the run ends, and are never trimmed before.
  - ESLint 10.13.0 + `@typescript-eslint/parser` 8.72.1, `npm run lint`: `no-restricted-imports` plus `no-restricted-syntax` for `import()`/`require()` of `@earendil-works/*` everywhere except `packages/agent-runtime`. Inline config is ignored (the web app has disable comments for Next.js rules this config does not load). The import-boundary test stays.
  - Web: chat routes in `REAL_API_ROUTES`; transcript paging; queued runs count as active while resyncing; duplicate SSE IDs dropped. `npm run redis:local -w @arp/api` mirrors `db:local`. Compose gains `agent-worker`.
  - Ticket 08 review follow-ups: S-1a now asserts that at least 10 of 20 runs have another run's provider request or tool execution between their own (observed 20/20); S-1b allows `usage: undefined` only on `toolResult`. Both pass; no escalation.
- **Decisions:**
  1. The API writes the user entry at admission, not the worker at run start (pi-integration §6.2 updated): durable before 202, shown immediately, and Redis never holds the only copy.
  2. The leading system message is not persisted; it is rebuilt per run from the run's configuration. Later Pi system messages are stored as `entry_kind = system` (data-model §4 updated) and left out of the transcript API, so **the contract is unchanged** (0.4.2).
  3. jsonb hazards: NUL and unpaired surrogates become U+FFFD in keys and values (also in `text` columns such as the title); tested end to end.
  4. Agent-runtime as a workspace dependency of `apps/api`; the worker is a second entry point of the same codebase and image (modular monolith).
  5. `agent_config_version_id` is nullable and omitted from responses until ticket 13. `file_refs` are refused with 422 rather than ignored. A unique-index violation maps to 409 `run_active`. An enqueue failure fails the run (`internal`) and returns 503 retryable.
  6. BullMQ 5.81.5 and ioredis 5.11.1 (the 5.x line; 6.x was too new to rely on). Jobs: `attempts: 1`, job ID = run ID.
- **For ticket 11:** `runAgentTurn` takes `signal` (abort) and `gate` (beforeToolCall: add the cancel check there); `cancel_requested_at` and `lease_until` exist; the cancel route is still served by the mock (Cancel fails against the real API). Repair must run before `loadMessages` in `runner.ts`; a queued run that never starts leaves a user entry with no reply. `convertToLlm` for `platform_interruption` isn't set yet.
- **For ticket 12:** runtime overflow already maps to `context_exceeded` (`isContextOverflowFailure`), without repair. `Session.context` comes from the last finished run's `usage` (`last_input_tokens`, `context_window`); there's no admission check.
- **For ticket 13:** replace `developmentRunnerDeps` (`apps/api/src/agent-worker/worker.ts`) and `createDevelopmentModel` (`packages/agent-runtime/src/model.ts`) with snapshot resolution; backfill `agent_runs.agent_config_version_id`, then add the FK and NOT NULL. Prompt changes need nothing special because the leading system message is rebuilt per run. Check whether providers accept earlier tool calls to tools no longer declared.
- **Evidence (2026-11-14, Node 22.23.5):**

| Check | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run lint` | exit 0 (and flags static, dynamic and `require` Pi imports in a scratch file) |
| `npm test` | api 56/56, mock-api 41/41, agent-runtime 34/34 |
| `npm run test:e2e` (mock) | 61/61 |
| `npm run test:e2e:real` (switcher + 2 real chat tests) | 13/13, two runs |
| `docker compose up --build` | all services healthy; a curl chat run succeeded through the agent-worker; `down -v` afterwards |
| `npm run build -w @arp/web` | succeeds |
| `npm audit --omit=dev` | 0 vulnerabilities (dev-only advisories exist in eslint's and shadcn's dependencies) |

- 2026-11-14 (independent review, Opus 5.5, of `c4378c2`): **Approve with notes.** No authorisation hole; nothing ticket 11 can't recover from. Access checks, `run_active` from the unique index, the claim guard, replay-to-live cursor, transcript rows and trigger, sequential tools, and attribution were checked and found sound.
  **Ticket 10 defects, both small, not yet fixed (give them to the ticket 11 agent first):**
  1. A run can end on SSE with no terminal event. The worker writes the terminal status (`apps/api/src/agent-worker/runner.ts:185`) before adding the terminal event (`:191`). If the stream read times out in that gap, or the final write fails, `apps/api/src/run-events.ts:86-90` closes the stream and the UI stays on "reconnecting". Fix: send `cursor_expired` with `data.run` in that case.
  2. SSE connections can leak. The close listener (`run-events.ts:61`) is registered after `await ownRun` (`:35`), so a disconnect during that check is missed and the read loop plus its Redis connection live until the run ends. Use `res.on('close')` and check `req.raw.destroyed`. There is also no cap on SSE connections per user.
  **For ticket 11:**
  3. Queued runs can get stuck for good (API crash between COMMIT and `queue.add` at `apps/api/src/chat.ts:222-225`; claim failing on a database error at `runner.ts:79` with `attempts: 1`; Redis losing the job). The session is then blocked: send and delete return `run_active`. Ticket 11 needs a sweep of old queued runs, not only expired leases.
  4. `loadMessages` (`apps/api/src/transcript-store.ts:87`) passes provisional rows from failed runs to the next run; repair must also handle a committed user entry with no reply.
  5. The first stream write and its EXPIRE are separate commands (`runner.ts:60-63`); use MULTI.
  6. Membership is checked only when the SSE stream connects.
  **Nice-to-haves:** the lint rule and the regex test both miss `import()` with a template literal and aliased `require`; `sendMessage`'s 503 `internal` isn't in the contract; `cursor_expired` falls back to `data: {}` when `getRun` fails (`run-events.ts:67`); the U+FFFD replacement would break signed thinking blocks with real providers (ticket 13); test gaps: "close doesn't cancel" passes trivially until a cancel path exists, mid-run replay may finish before reconnect at a 3 ms delay, the `run_active` test doesn't race two sends, and `TEST_REDIS_URL` pointed at the Compose Redis lets the Compose worker steal test jobs.
