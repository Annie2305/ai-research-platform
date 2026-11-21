---
title: Real API serves identity and workbenches; the web app mixes it with the mock through shared seed IDs
author: Annieteng
date: 2026-11-14
branch: feat/phase-2-backend
cost: { minutes: 1, tokens: 7246 }
id: l-347f52d7
scope: repo
status: active
src: agent
touches:
  - apps/web/lib/api-backend.ts
  - apps/mock-api/src/seed.ts
---

## Decided
- The migration runner lives in the repo (apps/api/src/db/migrate.ts): ordered NNNN_*.sql files, one transaction each, checksums in schema_migrations, an advisory lock, forward-only. Never edit an applied migration; add a new file.
- The web app picks a backend per route: REAL_API_ROUTES in apps/web/lib/api-backend.ts go to PLATFORM_API_URL when configured, and everything else goes to the mock. This works because the mock seed and the real dev seed share fixed user and workbench IDs (DEV_SEED in @arp/shared-types). When a route moves to the real API, add it to REAL_API_ROUTES.
- Fastify's ajv is configured with removeAdditional false and coerceTypes false. With Fastify's defaults, unknown body properties are dropped silently, which hides contract `additionalProperties: false` violations, and types are coerced.

## Tried and ruled out
- node-pg-migrate 9.0.0: it pins glob ~13.0.0, which has moderate advisories, so the runtime `npm audit --omit=dev` stops at 0. Removed.
- Throwaway PostgreSQL with a Unix socket in the scratch or temp dir: macOS limits socket paths to about 103 characters. The helper runs TCP only (`unix_socket_directories=''`).

## Watch out
- Fastify parses text/plain by default, so a non-JSON body becomes a 422 validation error rather than 415. app.ts removes that parser.
- `npm run test:e2e:real` WIPES the database at E2E_DATABASE_URL (reset, migrate, seed). Point it only at a throwaway database.
- The mock API and the real API both default to port 8080. To run both locally, move the mock (MOCK_API_PORT=8090) and set MOCK_API_URL to match.
- Local Node is 22.14, but agent-runtime's Pi packages need >=22.19, so `npm install` here needs --engine-strict=false.
