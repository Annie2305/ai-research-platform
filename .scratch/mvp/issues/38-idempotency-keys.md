# 38: Honour Idempotency-Key on the real API

**What to build:** The real API stores and honours `Idempotency-Key` on the POST routes the contract marks with it, using the `idempotency_keys` table from the data model, so a retried request returns the first response instead of repeating the effect (AR-11.4). Today `apps/api` validates the header and ignores it, so a retried "create workbench" makes a duplicate.

**Blocked by:** 10 Agent chat tracer bullet (so the message and run routes are covered too). Status codes decided by the Product Owner on 2026-11-18 (see Comments).

**Status:** done

- [x] A retried POST with the same key and body returns the original response and creates nothing new
- [x] The same key with a different body returns 422 `idempotency_key_reused`; the same key while the first request is still in progress returns 409 (for example `idempotency_request_in_progress`). Both are added to the contract, and each error body states the reason in its message (what differed, or that the first request is still running and to retry later)
- [x] Keys are scoped per user and expire as the data model says
- [x] Covered for workbench creation and for the session, message and run routes

## Comments

- 2026-11-14: Created by the orchestrator from the independent review of ticket 09 (`apps/api/src/app.ts:96-99, 125`). Not in the original 37 tickets.
- 2026-11-18: The Product Owner approved 422 when the payload differs and 409 while the first request is still in progress, and asked that every such error include its reason. Status set to ready-for-agent.

### 2026-11-21: implementation and evidence

Orchestrated: a Claude worker implemented it, a testing agent ran the suites, Codex `gpt-6.2-astra` reviewed it twice (read-only), and the orchestrator reviewed it and committed. Migration 0014, contract **0.4.13**.

- **Design** (`apps/api/src/idempotency/idempotency.ts`, shared helpers in `packages/shared-types/src/idempotency.ts`, the mock in `apps/mock-api/src/idempotency.ts`):
  - **Claim:** the first request with a key claims an `idempotency_keys` row under a lease, renewed while it runs. Another request with that key gets 409 `idempotency_request_in_progress` (retryable, and the message says the first request is still running).
  - **Stored result:** a success stores its status, the exact JSON body and keyed per-field digests (never the values), for 24 hours. A repeat with the same fields replays the stored status and body, after re-checking that the caller still has access.
  - **Different request:** the same key on a different request gets 422 `idempotency_key_reused`, naming the fields that differ (`details.fields`).
  - **Failures:** a failure before the effect releases the key. A failure after the effect has committed (for example a queue failure after `sendMessage` stored the message and run) stores that response, so a retry doesn't repeat the effect.
  - **Scope:** keys are scoped to (user, operationId).
  - **Streamed bodies:** upload and save bodies are compared by SHA-256 (the first request uses the committed version's hash; a repeat hashes the incoming stream).
  - **Purge:** the job-worker purges expired rows.
- **Routes:**
  - `createWorkbench`, `createSession` (header added to the contract), `sendMessage` (which starts the run), `uploadFile`, `saveContent`, `copyFile` and `restoreVersion`, on the real API and the mock.
  - `createGrant` and `submitSimulation` are marked in the contract but have no route yet (tickets 25 and 22). They should use the same wrapper when built.
- **Web:** Explorer and chat uploads send one key per file attempt and reuse it on Retry, so a retry after a lost response returns the saved version instead of adding another. The "may add another version" warning remains only after the replay window, when a key is older than about 23 hours. This closes the HC-05 and 43 known limit.
- **Tests:** `apps/api/test/idempotency.test.ts` covers:
  - replay of each route;
  - 422 naming the differing field;
  - 409 while a request is in progress, including a held, slowly streamed save;
  - 8 simultaneous requests giving exactly one effect;
  - per-user and per-operation scope;
  - expiry and purge;
  - re-checking access on replay;
  - a stored failure after the effect.

  Mock API tests mirror these. The E2E specs `upload-feedback.spec.ts` and `chat-attachments.spec.ts` cover Retry after a lost answer returning v1.
- **Review round 1 (Codex plus the orchestrator):** fixed nine findings:
  - **Lease:** 5 minutes, renewed every minute, with the expiry kept past the lease. A `guard(tx)` inside each effect's transaction (file writes, workbench creation, session creation, message send) renews the claim under a row lock and refuses with 409 if it was taken over, so a paused holder can't commit twice. `complete()` stores only for the owner.
  - **`complete()` failing:** it is retried 3 times, then the claim is held until expiry rather than released.
  - **Replay re-checks current access** (404/403), on the real API and the mock.
  - **Failures after the effect committed** are stored (the `committed()` hook).
  - **A repeat's fields are validated** like the first request's (no `expected_version` collision).
  - **Web replay window:** past 23 hours, a fresh key plus the warning.
  - **Mock:** purges expired entries on every request and rejects duplicate upload parts.
  - **Field digests** are HMAC-SHA256 over (user, operation, key, field). The real API's secret is derived from `LINEAGE_REDACTION_KEY` with domain separation, and a dedicated secret can replace it later.
  - Replaying `createWorkbench` for a removed workbench answers 404 (orchestrator, 2026-11-21).
- **Review round 2** (Codex plus the orchestrator) fixed:
  - lease renewal inside a long transaction uses `clock_timestamp()` and never moves the lease backwards;
  - `createSession` marks its effect committed before its follow-up read;
  - a duplicate gets 409 at once instead of queueing behind the row lock;
  - a replay authorises the stored target before comparing fields (no field disclosure after revocation), and streamed replays check access again after hashing;
  - the web clients show the past-the-window warning before Retry is clicked;
  - the mock's save validation and purging;
  - an `owner_token` index;
  - chat key cleanup.
- **Known limits:**
  - **Completion during a database outage:** if completion and its fallback hold both fail, a retry after the lease (5 minutes) can repeat the effect.
  - **Lost acknowledgement:** a COMMIT whose acknowledgement is lost is treated as a failure.
  - **Key rotation:** rotating `LINEAGE_REDACTION_KEY` makes outstanding replays answer 422 (there is no digest-key version).
  - **Crash window:** if the holder crashes after its effect commits but before its result is stored, a retry runs again once the lease lapses. Closing it would need the key row written inside each domain transaction.
  - **Unimplemented routes:** `createGrant` and `submitSimulation` aren't covered until those routes exist.
- **Verification (testing agent, final code):** generated types match contract 0.4.13; typecheck and lint clean; `npm test` (api 267 + 2 opt-in skips, mock 64, web 48, agent-runtime 38); API suite on S3 267 + 2; `compose-storage-sigkill.sh` PASS (migration 0014 in Compose); `idempotency.test.ts` 5 runs × 27/27; mock E2E 155/155; real E2E 88/88 (own database, Redis db 8); healthcheck probes 5/5; web production build OK; `upload-feedback` + `chat-attachments` `--repeat-each 3` 87/87.

