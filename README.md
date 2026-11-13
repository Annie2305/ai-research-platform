# AI Research Platform

A multi-workbench agentic research platform built on the Pi agent runtime.

- **Spec (baseline, signed off):** [docs/specs/ai-research-platform-spec.md](docs/specs/ai-research-platform-spec.md) (v0.4)
- **Architecture:** [docs/architecture](docs/architecture)
- **Decisions:** [docs/decisions/initial-adrs.md](docs/decisions/initial-adrs.md)
- **Contracts:** [docs/api](docs/api). The OpenAPI documents are the source of truth for generated types.
- **Plan:** [docs/implementation-plan.md](docs/implementation-plan.md)

## Current phase

**Phase 1: Frontend foundation.** The web app runs against a stateful mock API with **synthetic data only**.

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

### Workspace layout

| Path | Purpose |
|---|---|
| `apps/web` | Next.js UI |
| `apps/mock-api` | Phase 1 mock of the platform API, plus a mock content origin (ADR-017) |
| `packages/shared-types` | Types generated from the OpenAPI contracts. Don't edit `src/generated` by hand. |

**Toolchain note.** TypeScript is pinned to 5.9.3, because `openapi-typescript` 7.13 requires TypeScript 5.x. All dependency versions are pinned exactly (`.npmrc` `save-exact`).
