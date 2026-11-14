# AI Research Platform

A multi-workbench agentic research platform built on the Pi agent runtime.

- **Spec (baseline, signed off):** [docs/specs/ai-research-platform-spec.md](docs/specs/ai-research-platform-spec.md) (v0.4)
- **Architecture:** [docs/architecture](docs/architecture)
- **Decisions:** [docs/decisions/initial-adrs.md](docs/decisions/initial-adrs.md)
- **Contracts:** [docs/api](docs/api). The OpenAPI documents are the source of truth for generated types.
- **Plan:** [docs/implementation-plan.md](docs/implementation-plan.md)

## Current phase

**Phase 2: Backend and Pi agent.** Identity and workbenches run on the real API (`apps/api`, PostgreSQL). Everything else still runs on the stateful mock API. **Synthetic data only.**

## Development

Requires Node.js ≥ 22.14.

```sh
npm install
npm run generate      # regenerate @arp/shared-types from docs/api/*.openapi.yaml
npm run typecheck
npm test

npm run dev:mock      # mock API on :8080, mock content origin on :8081
npm run dev:web       # web app on :3000 (proxies /api to the mock)
```

### Real API (identity and workbenches)

The web app proxies `/api`. Routes the real API implements (`REAL_API_ROUTES` in `apps/web/next.config.ts`) go to
`PLATFORM_API_URL` when it's set; the rest go to the mock at `MOCK_API_URL`. Both backends seed the same users and
workbenches with the same IDs (`DEV_SEED` in `@arp/shared-types`), so seeded workbenches show their mock files and chats.
A workbench created on the real API has no files or chats in the mock yet.

**With Docker:** `docker compose up --build` starts PostgreSQL, Redis, a one-shot migrate-and-seed job and the API on
`:8080`. Then run the mock on another port and point the web app at both:

```sh
MOCK_API_PORT=8090 npm run dev:mock
MOCK_API_URL=http://localhost:8090 PLATFORM_API_URL=http://localhost:8080 npm run dev:web
```

**Without Docker** (needs the PostgreSQL 17 server binaries, for example `brew install postgresql@17`; set `PG_BIN` if they aren't found):

```sh
npm run db:local -w @arp/api -- start             # throwaway server on :55432, prints DATABASE_URL
export DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp DEPLOYMENT_ENV=local
npm run db:migrate -w @arp/api && npm run db:seed -w @arp/api
AUTH_MODE=dev DEV_AUTH_DEFAULT_USER=researcher npm run dev:api   # API on :8080
# then the mock and web commands above
npm run db:local -w @arp/api -- stop
```

**Dev auth** is local and CI only: the API refuses to start with `AUTH_MODE=dev` unless `DEPLOYMENT_ENV` is `local`
or `ci` (AR-13.2). A request names its user in the `x-dev-user` header (unknown users are created on first use);
without it, the user is `DEV_AUTH_DEFAULT_USER`.

**Tests.** `npm test` runs the API's HTTP-seam tests against real PostgreSQL: a throwaway server from the local
binaries, or the server at `TEST_DATABASE_URL` (a URL without a database name). Each run creates and drops its own
database. `npm run test:e2e` runs the E2E suite on the mock alone; `E2E_DATABASE_URL=<url> npm run test:e2e:real`
runs the switcher tests against the real API (that database is wiped and re-seeded).

### Models and agent configuration (ticket 13)

Every run uses its workbench's saved **agent configuration snapshot** (model, tools, skills, parameters). The dev seed
gives each seeded workbench the scripted development model, so chat works without any external provider. A workbench
without a snapshot can't start runs (`config_invalid`).

- **Register a model** (Platform Admin only; the dev seed has the `platform-admin` user): `POST /api/v1/catalog/models`
  with a complete pi-ai `Model` as `pi_model` and a **secret reference**, never the key: `env:MODEL_SECRET_<NAME>`
  (read by the agent-worker from its environment, per request; only `MODEL_SECRET_*` names are accepted) or `none`
  for a keyless internal gateway (not allowed for Anthropic). Supported `pi_model.api` values: `openai-completions`
  (also OpenAI-compatible internal gateways), `openai-responses`, `anthropic-messages`, `google-generative-ai`.
- **Select it for a workbench** (owner only): `PUT /api/v1/workbenches/{id}/agent-config` with
  `If-Match: "<current version>"` (`"0"` before the first save). Each save is a new immutable version.
- **Endpoint policy:** outside `local` and `ci`, both the API and the agent-worker require `MODEL_ENDPOINT_ALLOWLIST`
  (comma-separated origins of the approved internal endpoints). Other endpoints are rejected on registration, on save
  and when a run resolves; a run never falls back to another model. The scripted development model only runs in local
  and ci.
- **Live test with Google (development only):** start the worker with `MODEL_SECRET_GOOGLE` set, register
  `google-generative-ai` with `secret_ref: "env:MODEL_SECRET_GOOGLE"`. An opt-in test drives Gemma 4 through the whole path:
  `ARP_LIVE_GOOGLE=1 GOOGLE_API_KEY=… npm test -w @arp/api -- live-google`. Provider requests that fail before any
  output (Gemma 4 returns HTTP 500 on roughly 40% of first attempts) are retried up to 3 times; agent runs never are.

### Workspace layout

| Path | Purpose |
|---|---|
| `apps/web` | Next.js UI |
| `apps/api` | Platform API: identity, workbenches, membership authorisation; SQL migrations in `apps/api/migrations` |
| `apps/mock-api` | Phase 1 mock of the platform API, plus a mock content origin (ADR-017) |
| `packages/shared-types` | Types generated from the OpenAPI contracts. Don't edit `src/generated` by hand. |

**Toolchain note.** TypeScript is pinned to 5.9.3, because `openapi-typescript` 7.13 requires TypeScript 5.x. All dependency versions are pinned exactly (`.npmrc` `save-exact`).
