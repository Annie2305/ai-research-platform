# 11: Cancellation, one active run, interrupted-turn repair

**What to build:** Cancelling a run stops it promptly even if pub/sub delivery is lost; only one run per session can be active; a run interrupted by cancel or worker loss leaves a repaired, provider-valid transcript the session can continue from (ADR-013, ADR-022, AC-16 mock-tool parts).

**Blocked by:** 10 Agent chat tracer bullet

**Status:** ready-for-agent

- [x] Cancel during a blocking mock tool ends the run as cancelled, and the turn is repaired
- [x] With pub/sub disabled, cancel still completes through polling within the poll interval plus grace
- [x] A second message while a run is active returns `run_active` (enforced by the database)
- [x] Killing the agent worker mid-turn fails the run with `worker_lost`; the transcript keeps the tool call plus synthetic result and interruption entry; the session continues
- [x] Agent runs are never retried automatically

## Comments

**2026-11-14 (complete):** Every acceptance check passes. Started by Codex (stopped at its usage limit, mid-edit), finished by Claude Opus 5.5, concurrency reviewed by Claude Fable 5.2.

- **Cancel:** `POST /agent-runs/{id}/cancel` on the real API (202, idempotent; `run_terminal` once finished; `not_found` for other users). It sets `cancel_requested_at` and publishes on `run-control:{id}`. The worker aborts on pub/sub, and also polls PostgreSQL every 2 s (and checks in `beforeToolCall`), so cancellation still works when pub/sub is lost. The web proxy now sends cancel to the real API.
- **Repair** (`repairInterruptedTurns`, `apps/api/src/chat/transcript-store.ts`): runs at run end in the same transaction as the terminal status, again before each run and at admission. It is idempotent through the interruption marker. Unmatched tool calls get a synthetic error result based on `tool_executions`; executions still `started` become `interrupted`; a `platform_interruption` entry is appended and turned into a user message for the provider (`convertToLlm` in `run-turn.ts`). `loadMessages` skips provisional rows.
- **Worker loss:** a sweeper in every worker (every 2 s, `SKIP LOCKED`) fails runs whose lease has expired as `worker_lost`. Queued runs older than 30 s are failed only when their BullMQ job is gone or finished without claiming them, so a backlog behind busy workers is never swept. Writes from a stale worker are fenced (`withRunLock` checks the run is still `running`), and a late `finish()` does nothing.
- **Never retried:** jobs have `attempts: 1`, and a claimed-twice or swept run is `skipped`.
- **Ticket 10 review items:** 1 (a terminal stream with no terminal event now serves `cursor_expired`), 2 (`res.on('close')` plus a destroyed check), 3 (the queued-run sweep), 4 (provisional rows and a user entry with no reply are repaired), 5 (first event and EXPIRE in one MULTI), 6 (membership re-checked while streaming) are fixed.
- **Fable 5.2 review, five defects fixed:** (1) the sweeper killed healthy queued runs in a backlog; it now checks the BullMQ job state. (2) Repair added tool results for tool calls inside errored or aborted assistant messages, which Pi drops from requests, so the provider would see orphan tool results; those messages are now skipped. (3) Errored, aborted and failed runs recorded 0 input tokens and hid a full context; see ticket 12. (4) `started` tool executions stayed `started` on terminal runs. (5) A fenced worker could still publish `text_delta`. Mutation check: reverting fix 1 or 2 makes its new test fail.
- **Also fixed:** the web client sent `content-type: application/json` on bodyless requests, so the real API answered cancel with 422 (`apps/web/lib/api.ts`).
- **Tests:** api 65/65, new in `apps/api/test/agent-runner.test.ts`: cancel by polling with pub/sub missed, prompt cancel by pub/sub (poll pushed to 60 s), worker lost mid-tool (lease expiry, sweep, fencing, session continues), backlog not swept, gone job swept and never retried, errored tool call not repaired. E2E real: cancel, reload, continue (`tests/e2e/chat-real.spec.ts`).
- **Evidence (2026-11-14, Node 22.23.5):** `npm run typecheck` exit 0; `npm run lint` exit 0; `npm test` api 65/65, mock-api 41/41, agent-runtime 34/34; `test:e2e` 61/61; `test:e2e:real` 15/15 twice. Docker Compose was not re-run.
- **Left open:** `AGENT_DEV_TOOL_DELAY_MS` is a development-only knob. Admission uses `DEVELOPMENT_MODEL_LIMITS` until ticket 13 adds snapshots.
