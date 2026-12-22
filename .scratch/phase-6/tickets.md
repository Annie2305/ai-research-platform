# Phase 6 tickets: enterprise deployment

Phase 6 takes the finished MVP into the company's Kubernetes. Its gates G1–G11 are in `docs/implementation-plan.md` › Phase 6. These tickets cover what can be built outside the company now (01–03), the handoff to the coding agent that continues inside the company (08), and the work that needs company answers first (04–07).

Product Owner, 2026-12-13:
- 01 includes the local `kind` validation, so it isn't finished until the chart runs.
- OIDC (04) and the CI pipeline (05) wait for company answers. The Product Owner doesn't know yet whether apps connect to SSO themselves or sit behind a company login proxy, or whether the company has a standard pipeline.
- Inside the company, the coding agent **Kimi K3** continues the work: 04–07 and MVP ticket 39. Ticket 08 is its handoff document.

Product Owner, 2026-12-23: tickets 13–15 (the recipe → simulate → analyse → iterate loop, ADR-026 Proposed) also go to Kimi K3 inside the company, where the real simulator and how engineers use the platform are known.

| Ticket | Scope | Gate | Status |
| --- | --- | --- | --- |
| [01](issues/01-helm-chart-local-kind.md) | Helm chart for web, api, workers and migrate, verified on a local `kind` cluster | G8 (in part) | done |
| [02](issues/02-ingress-two-origins-networkpolicy.md) | Ingress for the app and content origins, and NetworkPolicies | G6, G8 (in part) | done |
| [03](issues/03-deployment-guide.md) | Step-by-step deployment guide for the company | G8 (in part) | done |
| [04](issues/04-oidc-sso.md) | Company SSO in place of dev auth | G4 | needs-info |
| [05](issues/05-company-ci-pipeline.md) | Build, test and push in the company CI | G2, G8 (in part) | needs-info |
| [06](issues/06-production-sandbox-runtime.md) | Production sandbox runtime on Kubernetes (RA-01 C8) | G1 | needs-info |
| [07](issues/07-punderfill-adapter.md) | punderfill adapter, verified in the company | G3 | needs-info |
| [08](issues/08-kimi-k3-handoff.md) | Handoff document for Kimi K3 | — | done |
| [09](issues/09-database-outage-503.md) | A database outage answers 503 retryable, not 500 (audit finding 2) | — | done |
| [10](issues/10-proxy-early-upload-refusal.md) | An upload the API refuses early reaches the browser as that refusal, not 502 (audit finding 1) | — | done |
| [11](issues/11-shared-api-test-helpers.md) | One shared set of API test helpers (audit finding 3; later cleanup) | — | ready-for-agent |
| [12](issues/12-dev-seed-before-first-sign-in.md) | The dev seed survives a sign-in that happens first (audit finding 4; later cleanup) | — | ready-for-agent |
| [13](issues/13-continue-after-simulations.md) | The agent continues on its own when its simulations finish (ADR-026, Proposed) | — | ready-for-agent |
| [14](issues/14-recipe-optimization-loop.md) | Recipe optimisation loop with a replaceable algorithm (ADR-026, Proposed) | — | needs-info |
| [15](issues/15-agent-run-limits.md) | An agent run has a limit on tool calls and on time | — | ready-for-agent |

Not ticketed yet: G5 (D-01 attribution), G9 (MVP ticket 35), G10 (staging fallback), G11 (Phase 5 known limits). MVP ticket 39 (LiteLLM gateway, G7) stays in `.scratch/mvp/issues/`.
