---
title: "A database outage must answer 503, and every database connection needs its own error listener or the process dies"
author: Annieteng
date: 2026-12-13
branch: feat/phase-6-deployment
cost: { minutes: 1, tokens: 2449 }
id: l-ff742903
scope: repo
status: active
src: agent
touches:
  - apps/api/src/db/unavailable.ts
  - apps/api/src/db/pool.ts
  - apps/api/src/app.ts
  - apps/api/src/files/routes.ts
---

## Decided
- A PostgreSQL outage (refused connection, restart, failover, connection limit) answers 503 `internal` with `retryable: true` and `Retry-After: 5`, not 500. One classifier decides what counts as an outage; everything else stays 500.
- Give every pooled client an `error` listener when the pool creates it, because pg-pool drops its own listener while a client is checked out, and a client whose socket dies emits `error`; with no listener the whole API or worker process crashes. Found in review, reproduced with `pg_terminate_backend` mid-transaction.
- A refused upload's remaining body is read and discarded (bounded by the route's size limit, 5 s idle, 30 s overall on the monotonic clock) instead of closing the socket at once, because closing at once made the web proxy, still writing the body, fail with EPIPE and show the user 502 instead of the real refusal.

## Tried and ruled out
- Calling every refused socket error "Database unavailable": the object store raises the same socket codes, so a bare socket code answers "Service temporarily unavailable".
- Logging the error message on an outage: a wrapping error can carry a connection string; log only the allowlisted code and a fixed reason.
- A drain with only an idle timer: a client dripping a byte every few seconds held the socket for minutes.

## Watch out
- `req.raw.destroyed` is already true once a body has been read to the end; use `req.raw.aborted` or the socket's state to tell a client that went away.
- A client that aborts an upload rejects the body with ECONNRESET too; don't classify that as an outage.
- Outages after an idempotent request has committed are still stored as its result (existing idempotency rule), so a same-key retry can replay a failure.

In the code: `apps/api/src/db/unavailable.ts` (`findUnavailable`, `sendUnavailable`, `safeFailureLog`), `apps/api/src/db/pool.ts` (`createPool` per-client listener), `apps/api/src/app.ts` (error handler, `clientGone`), `apps/api/src/files/routes.ts` (`streamedBody`, `drain`, `DRAIN_IDLE_MS`, `DRAIN_DEADLINE_MS`); tests `database-unavailable.test.ts`, `proxy-upload-refusal.test.ts`. Phase 6 tickets 09 and 10.
