# 09: Backend walking skeleton

**What to build:** The web app runs against the real API instead of the mock for identity and workbenches: PostgreSQL with versioned migrations, Docker Compose for the backend services, request IDs and the error envelope, dev auth that refuses to start outside local or CI, and membership-based authorisation. The workbench switcher works end to end on the real backend (AR-11, AR-13.2).

**Blocked by:** 08 Pi runtime spikes S-1a to S-1d

**Status:** ready-for-agent (implementation complete, including Compose; see the ticket 10 verification below)

- [x] Compose starts API, PostgreSQL and Redis; health checks pass
- [x] Create, list, get and rename workbench work through the real API; non-members get `not_found`
- [x] The API refuses to start with dev auth outside local or CI
- [x] Every response carries a request ID; errors use the contract's error envelope
- [x] Existing switcher E2E tests pass against the real backend

## Comments

**2026-11-14 (four of five boxes met; Compose not run):** The real API (`apps/api`, `@arp/api`) serves identity and workbenches from PostgreSQL. The web app takes those routes from it and everything else from the mock.

- **Compose box left unticked.** This machine has no Docker. `compose.yaml` (postgres 17.6, redis 7.4.5, a one-shot `migrate` job that migrates and seeds, and `api` on `127.0.0.1:8080`; networks `edge` and internal `app`) and `apps/api/Dockerfile` (node 22.22.0-slim, tsx) are written but have never run. Instead I checked: the image's install and run steps in a scratch copy of its layout (`npm ci --workspace @arp/api --omit=dev`, then migrate, seed, start, `/healthz` 200); the Compose health-check commands against Homebrew instances (`pg_isready` accepting connections, `redis-cli ping` returned PONG); and the API health-check command (exit 1 when the API is down). **Someone with Docker must run `docker compose up --build` and tick the box.**
- **What's built:**
  - Routes `GET /healthz` (pings PostgreSQL; 503 in the envelope when it's down), `GET /api/v1/me`, and `GET`/`POST /api/v1/workbenches` (keyset cursor, `limit` 1..200). Also `GET`/`PATCH /api/v1/workbenches/{id}`: rename or replace settings, owner only (403 `forbidden` for an editor or viewer), and the ID never changes.
  - `X-Request-Id` on every response, including 401, 404, 422 and unknown routes. A safe inbound ID is kept; anything else is replaced with a UUID. Every error uses the contract `Error` envelope, with `request_id` equal to the header.
  - The central authorisation module is `src/workbench/authorization.ts`. A non-member, an unknown ID and a malformed ID all get the same `not_found`.
  - The dev auth kill switch is in `src/config.ts`. With `AUTH_MODE=dev`, startup exits 78 unless `DEPLOYMENT_ENV` is exactly `local` or `ci`; an unset value is refused. A missing or unknown `AUTH_MODE` is also refused. Seeding and DB reset carry the same guard.
- **Decisions:**
  1. **Fastify 5.12.7**, because the docs don't name a framework. It's mature, validates JSON Schema with ajv (configured to reject unknown properties instead of stripping them, and never to coerce types), supports request IDs, and gives the error and not-found hooks the envelope needs. **pg 8.23.1** is the PostgreSQL client. **tsx 4.23.15** runs TypeScript, as in the mock.
  2. **The migration runner is about 80 lines in-repo** (`src/db/migrate.ts`): ordered `NNNN_*.sql` files, one transaction per file, a `schema_migrations` table with SHA-256 checksums (an applied file that changes stops the run), an advisory lock, and forward-only migrations. I first installed node-pg-migrate 9.0.0, but it pins a `glob` with moderate advisories, which broke the 0-vulnerability runtime audit, so I removed it.
  3. **Migration 0001 contains only `users`, `workbenches` and `workbench_members`**, with data-model §2 columns and checks. `current_agent_config_version_id` has no FK yet; ticket 13 adds it with `agent_config_versions`. I skipped `audit_events` and `idempotency_keys` (not needed for these boxes). **`Idempotency-Key` is validated (8..128) but not yet honoured**, same as the mock.
  4. **IDs are UUIDv7 made in the app** (PG 17 has none). They're monotonic within a process, so `ORDER BY id` is creation order.
  5. **Dev auth uses headers**, which mirrors the mock's `x-mock-user`. `x-dev-user: <subject>` maps to `identity_provider_id = dev:<subject>`. Unknown subjects are provisioned just in time (as SSO will be), and with no header the user is `DEV_AUTH_DEFAULT_USER`. Production SSO (F-29) will issue the `arp_session` cookie.
  6. **Backend selection is by configuration.** `apps/web/next.config.ts` sends `REAL_API_ROUTES` (`/me`, `/workbenches`, `/workbenches/:id`) to `PLATFORM_API_URL` when it's set, and everything else to the mock. The mock seed and the real dev seed share fixed IDs (`DEV_SEED` in `@arp/shared-types`), so seeded workbenches still show their mock files and chats. A workbench created on the real API has no mock files yet; the explorer shows its load error. Without `PLATFORM_API_URL`, nothing changes from Phase 1.
  7. **Tests need real PostgreSQL** (ADR-006). The API tests use `TEST_DATABASE_URL`, or start a throwaway server from the local binaries (`scripts/local-postgres.ts`). Each run gets its own database, which is dropped afterwards. `npm run db:local -w @arp/api -- start|stop` does the same for development. `shell.spec.ts` now uses `unique()` names, per the E2E learning.
- **Evidence (2026-11-14):**

| Check | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` | api 37/37, mock-api 41/41, agent-runtime 27/27 |
| `npm run test:e2e` (mock only) | 61/61 |
| `npm run test:e2e:real` (switcher spec against real API and PostgreSQL) | 11/11, two runs; rows confirmed in PostgreSQL |
| Full E2E suite in the mixed setup (informational) | 61/61 |
| `npm run build -w @arp/web` | succeeds |
| `npm audit --omit=dev` | 0 vulnerabilities |

- **Notes for ticket 10:** `REDIS_URL` is already set on the Compose `api` service, but no Redis client exists yet. Add BullMQ/ioredis pinned and check the audit. Add new routes to `REAL_API_ROUTES`. Sessions reference `workbenches.id` and `users.id`. Authorise through `authorize()` (add actions there). Local Node is 22.14, below Pi's `>=22.19` engine, so `npm install` needs `--engine-strict=false` here; the Docker image uses 22.22.


- 2026-11-14 (independent review, Opus 5.5): **Approve with notes**, no security or authorisation defects in `80a2954`. api 37/37 against a throwaway PostgreSQL 17; typecheck passes. Kill switch, parameterised queries, `authorize()` coverage, indistinguishable `not_found`, schema against data-model §2, request IDs, and the Compose and Dockerfile layout were all checked and found sound. Follow-ups, none blocking:
  1. `apps/api/src/app.ts:96-99, 125`: `Idempotency-Key` is validated then ignored, so a retried POST creates a duplicate workbench. AR-11.4 requires it. Tracked in ticket 38.
  2. `apps/api/src/migrate.ts:44-72`: lock, per-file transaction and checksum checks look right but are untested (edited migration, failed migration rolling back, two runners at once). Handed to ticket 11's agent.
  3. `apps/web/next.config.ts:11`: `MOCK_API_URL` defaults to `localhost:8080`, the Compose API's port, so forgetting it sends mock-only routes to the real API (404). `PLATFORM_API_URL` is also fixed at build time in a production build. Handed to ticket 11's agent.
  4. `apps/api/src/workbenches.ts:35`: name length uses UTF-16 units while the schema and database count code points (61 to 120 emoji pass the schema then get 422). Handed to ticket 11's agent.
  5. AR-13.4 audit of sign-ins and denials is not built yet; it belongs to ticket 24.
  Contract gaps confirmed, plus two more: PATCH workbench code adds `minProperties: 1` that the contract lacks, and 413 and 415 are listed nowhere.

- 2026-11-14 (Compose verified during ticket 10, Opus 5.5): Docker (Colima, Docker 29.5.2, Compose 5.7.1) became available, so the Compose box is ticked. `docker compose up --build -d` with ticket 10's `compose.yaml` (which adds the `agent-worker` service) built the image, `migrate` applied 0001 and 0002 and loaded the dev seed, and `postgres`, `redis` and `api` all reported `healthy`; `GET /healthz` on 127.0.0.1:8080 returned `{"status":"ok"}`. A session and message sent with curl ran through the agent-worker (SSE: `run_started`, 40 `text_delta`, `tool_call_started`, `tool_call_finished`, `run_finished`; transcript of four committed entries). The stack was taken down with `docker compose down -v`. The Dockerfile no longer needs `--engine-strict=false` (it now also installs `@arp/agent-runtime`, and the image's Node 22.22 meets Pi's engine).
