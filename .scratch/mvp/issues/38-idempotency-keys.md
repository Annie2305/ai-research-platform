# 38: Honour Idempotency-Key on the real API

**What to build:** The real API stores and honours `Idempotency-Key` on the POST routes the contract marks with it, using the `idempotency_keys` table from the data model, so a retried request returns the first response instead of repeating the effect (AR-11.4). Today `apps/api` validates the header and ignores it, so a retried "create workbench" makes a duplicate.

**Blocked by:** 10 Agent chat tracer bullet (so the message and run routes are covered too). Status codes decided by the Product Owner on 2026-11-18 (see Comments).

**Status:** ready-for-agent

- [ ] A retried POST with the same key and body returns the original response and creates nothing new
- [ ] The same key with a different body returns 422 `idempotency_key_reused`; the same key while the first request is still in progress returns 409 (for example `idempotency_request_in_progress`). Both are added to the contract, and each error body states the reason in its message (what differed, or that the first request is still running and to retry later)
- [ ] Keys are scoped per user and expire as the data model says
- [ ] Covered for workbench creation and for the session, message and run routes

## Comments

- 2026-11-14: Created by the orchestrator from the independent review of ticket 09 (`apps/api/src/app.ts:96-99, 125`). Not in the original 37 tickets.
- 2026-11-18: The Product Owner approved 422 when the payload differs and 409 while the first request is still in progress, and asked that every such error include its reason. Status set to ready-for-agent.
