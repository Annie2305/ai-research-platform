# 14: Phase 2 exit

**What to build:** Confirm the Phase 2 exit criterion (users can chat with an agent and run a mock tool) and record evidence.

**Blocked by:** 11, 12, 13, 30, 31, 32, 33

**Status:** done

- [x] AC-02, AC-03, AC-18 and the mock-tool parts of AC-16 pass
- [x] The skill, prompt and bundle parts of AC-19 pass (ADR-023)
- [x] Exit evidence recorded in the implementation plan

## Also fix while here (audit 2026-11-14)

- [x] Verify real-backend cancellation never leaves a toolCall without its tool_result, including after tool completion. See [audit #4](../../../docs/archive/2026-11-14-ponytail-audit.md#4-cancelling-after-the-tool-call-finishes-leaves-a-tool-call-with-no-result).
- [x] Verify null, array and non-JSON request bodies return 4xx, never 500, on the real backend. See [audit #8](../../../docs/archive/2026-11-14-ponytail-audit.md#8-a-json-body-of-null-or-an-array-returns-500).
- [x] Verify real-backend reconnect after cursor expiry drops or repeats no events, with or without a cursor. See [audit #13](../../../docs/archive/2026-11-14-ponytail-audit.md#13-reconnecting-without-a-cursor-after-expiry-skips-one-event).

## Comments

### 2026-11-14 — exit evidence (Claude, Opus 5.5)

Phase 2 exit is met. The per-AC evidence and the exit-check table are in `docs/implementation-plan.md` § Phase 2. Most criteria were already covered by tickets 09–13 and 30–33; this ticket filled four gaps and changed no production code.

**Audit checks on the real backend:**

- **#4 cancel after the tool finished:** new `agent-runner.test.ts` cases cancel (a) while the follow-up text streams and (b) as the tool returns. Both keep the intro text, the tool call, its real (non-synthetic) result and a `platform_interruption`, and the next run gets a history where every tool call has one result. The partial follow-up (`"Here"`, or empty content in case b) is stored as an aborted assistant message, which pi-ai drops when building provider requests (`transform-messages.js`, `stopReason` `aborted`). Passed first time: the real worker persists turn by turn, so the mock's defect doesn't exist here.
- **#8 non-object bodies:** new `request-bodies.test.ts` sends `null`, `[]`, `[{…}]`, a string, a number, malformed JSON and an empty body to all 13 body-taking routes as a Platform Admin owner, so authorisation can't mask a crash. All return 422 `validation_failed`; `text/plain` returns 415. Every route has a `type: object` body schema, so no code change was needed.
- **#13 reconnect after expiry:** already covered by `chat.test.ts`. The real stream is never trimmed and expires as a whole, so the mock's `expiredBefore` off-by-one has no counterpart. With no cursor the replay equals the whole Redis stream; resuming from the first, a middle and the second-to-last event gives exactly the rest; after expiry an old cursor and no cursor both get `cursor_expired` with the persisted run.
  - **Edge recorded, not fixed:** the worker writes the terminal status to PostgreSQL before appending the terminal event. A reader whose 5 s `XREAD BLOCK` times out inside that gap of a few milliseconds sends `cursor_expired` with the persisted state instead of the terminal event. The client recovers from the state, so nothing is lost, but one more short read before declaring expiry would close it.

**Other gaps filled:**

- **AC-16(b) with real processes:** new `worker-process.test.ts` spawns the agent-worker entry point (`node --import tsx`, one process so SIGKILL reaches the worker and not a `tsx/cli` launcher), SIGKILLs it mid-tool, and starts a second worker process whose sweeper fails the run with `worker_lost`. Checks the transcript (tool call, synthetic error result, interruption), `tool_executions` `interrupted`, exactly one `run_failed`, and a successful next message on the survivor. The workers use Redis db 9 so they never take other test files' jobs. Ran 3/3 alone and 3/3 in the full suite. Ticket 11 had covered this only by expiring the lease in-process.
- **AC-18 SSE code:** the provider-overflow test now asserts `run_failed{code: context_exceeded}` on the run's event stream.
- **Bundle flake:** `bundles.test.ts` compared the whole `agent_runs` row, and an in-process worker from another test file sharing the queue could move the run's status mid-test. It now compares the configuration reference (`agent_config_version_id`, which AC-19 is about) and asserts it equals the saved snapshot.

**Validation:**

- `npm ci` (the worktree's `node_modules` was stale), `npm run typecheck`, `npm run lint`: pass.
- `npm test`: API 130 passed / 1 live-provider skip, mock 43, web 2, runtime 37 = 212 passed. The full API suite was run three times after the final test changes, all green.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e`: 82/82.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket14 E2E_REDIS_URL=redis://127.0.0.1:56379/14 npm run test:e2e:real`: 29/29. Isolated database and Redis db; the preview was untouched.
- `NEXT_DIST_DIR=.next-e2e npm run build -w @arp/web`: succeeded. `npm audit --omit=dev`: 0 vulnerabilities. `git diff --check` and `DO_NOT_TRACK=1 trail check`: no conflicts.
- The E2E suites ran before the last test-only edits (worker-process isolation, a type fix); no app code changed after them.

**Not covered here:** AC-16 (c), (d) and (e) need `run_python` and the sandbox (Phase 5). The terminal-event race above is a candidate for a small follow-up.
