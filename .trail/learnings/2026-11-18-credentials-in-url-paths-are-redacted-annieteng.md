---
title: "Credentials in URL paths are redacted from the matched route, not by matching the URL text"
author: Annieteng
date: 2026-11-18
branch: feat/phase-3-storage
cost: { minutes: 20, tokens: 378133 }
id: l-7c05fd7f
scope: repo
status: active
src: agent
touches:
  - ".scratch/mvp/handoff.md"
  - ".scratch/mvp/issues/46-phase-3-hardening.md"
  - README.md
  - apps/api/src/app.ts
  - apps/api/src/files/content.ts
  - apps/api/src/files/files.ts
  - apps/api/src/files/tools.ts
  - apps/api/src/job-worker/cycle.ts
  - apps/api/src/job-worker/main.ts
  - apps/api/src/storage/default.ts
---

## Decided
Request logs hide preview and download tokens by using the route Fastify matched: they log the route pattern with the SHA-256 of the `token` param (the same hash the token table stores). Only URLs that match no route get decoded and then redacted by shape. Damaged staged bytes are found by a rolling scrub on every job-worker pass, not only while packing.

## Tried and ruled out
- A regex on the raw request URL (`/p/<token>`): Fastify decodes the path before routing, so `/%70/<token>` reaches the preview route while the regex misses it, and the raw token gets logged. The Codex review found and reproduced this.
- Counting damaged staged bytes only when `pack` meets them: the count lives in memory, and a backlog too small to pack is never looked at again. After a restart, the alert disappeared for good.

## Watch out
- A new route that carries a credential in its path must name the param `token`, or the serializer won't hash it.
- Fastify answers malformed URLs (400 bad URL, 414 param too long) without calling the app's error handler.
- The API test database is shared and persists between runs, and other tests leave damaged staged blobs in it. Assert on your own version IDs, not on global counts.

In the code: `loggedUrl` / `tokenSafeLogger` in apps/api/src/app.ts; `Storage.scrubStaged` (32 per pass, SQL `sha256(bytes)`) and `noteDamaged` in apps/api/src/storage/storage.ts; tests in apps/api/test/content.test.ts and storage.test.ts.
