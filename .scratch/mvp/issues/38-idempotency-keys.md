# 38: Honour Idempotency-Key on the real API

**What to build:** The real API stores and honours `Idempotency-Key` on the POST routes the contract marks with it, using the `idempotency_keys` table from the data model, so a retried request returns the first response instead of repeating the effect (AR-11.4). Today `apps/api` validates the header and ignores it, so a retried "create workbench" makes a duplicate.

**Blocked by:** 10 Agent chat tracer bullet (so the message and run routes are covered too). The status code for `idempotency_key_reused` is not in the contract; the Product Owner must decide it first.

**Status:** needs-triage

- [ ] A retried POST with the same key and body returns the original response and creates nothing new
- [ ] The same key with a different body returns `idempotency_key_reused` with the status the contract defines
- [ ] Keys are scoped per user and expire as the data model says
- [ ] Covered for workbench creation and for the session, message and run routes

## Comments

- 2026-11-14: Created by the orchestrator from the independent review of ticket 09 (`apps/api/src/app.ts:96-99, 125`). Not in the original 37 tickets.
