# Company agent handoff

| | |
|---|---|
| **Status** | Handoff for the work that continues inside the company. Written 2026-12-13 (Phase 6 ticket 08), on `feat/phase-6-deployment` after `affed73`. Section 3.6 added 2026-12-23 (tickets 13–15, ADR-026). |
| **Audience** | **Kimi K3**, the coding agent that takes over Phase 6 tickets 04–07 and 13–15 and MVP ticket 39 after the repository moves into company Git (Product Owner, 2026-12-13). Also any company engineer. No earlier context or chat history is assumed. |
| **Model** | [punderfill adapter handoff](punderfill-adapter-handoff.md), the brief for ticket 07 |

You continue a working platform. Phases 1–5 (the MVP) are done and merged: an AI research workbench where users chat
with an agent that reads files, runs Python in a sandbox and submits simulations. Phase 6 makes it deployable on the
company's Kubernetes. The Helm chart, the Ingresses and NetworkPolicies, the outage and upload fixes and the deployment
guide are done (Phase 6 tickets 01, 02, 03, 09, 10). What is left needs the company: its sandbox runtime, its
simulator, its model gateway, its SSO and its CI. Those are your tickets.

Every claim here names a file, ticket, ADR or gate. If one has moved, trust the repository over this page and fix the
page in your next PR.

## 1. Start here

1. Read [`AGENTS.md`](../../AGENTS.md), then [`docs/conventions.md`](../conventions.md) (rules every change follows).
2. Read [`.scratch/mvp/handoff.md`](../../.scratch/mvp/handoff.md): current state, working rules, gotchas. The
   test-isolation gotchas apply anywhere (API test files share one database and Redis queue; E2E next to a running
   preview needs its own database and Redis DB). The Mac, iCloud and Colima specifics, and "Local preview", describe
   the Product Owner's machine: read them as history.
3. Read the ticket you are starting, all of it, including `## Comments` (decisions are recorded there).
4. Read the documents section 3 lists under **Read first** for that ticket.

## 2. Where things are

| What | Where |
|---|---|
| Entry point for agents | `AGENTS.md` (this page is linked from it). Kimi Code CLI loads `AGENTS.md` and `.kimi/AGENTS.md` from the project root down into its system prompt (MoonshotAI/kimi-cli, `load_agents_md`). If the company runs Kimi K3 in another harness, check which file it reads and point that file here. |
| Conventions | `docs/conventions.md`: one table; a change to a convention lands in the same commit as the code |
| Current state and working rules | `.scratch/mvp/handoff.md`; older snapshots in `.scratch/mvp/handoff-archive/` |
| Tickets | One file per ticket: `.scratch/phase-6/issues/NN-*.md` (Phase 6) and `.scratch/mvp/issues/NN-*.md` (MVP). Each has a `Status:` line near the top (`docs/agents/triage-labels.md`); finished tickets are `Status: done`. Phase 6 table: `.scratch/phase-6/tickets.md`. Format: `docs/agents/issue-tracker.md` |
| Spec, glossary, acceptance criteria | `docs/specs/ai-research-platform-spec.md` (§ Glossary; AC-01 to AC-20; decisions D-01 to D-09) |
| Decisions | `docs/decisions/initial-adrs.md` (ADR-001 to ADR-024; ADR-025 is kept for ticket 06's sandbox runtime, ADR-026 is Proposed for the recipe loop, the next free is ADR-027) |
| Gates before production | `docs/implementation-plan.md` › Phase 6, gates G1–G11 |
| Security model and the accepted risk | `docs/architecture/security-boundaries.md`; RA-01 in §8 |
| Deploying | `docs/architecture/deploy-guide.md` (the procedure, ticket 03), `docs/architecture/deployment.md` (reference: images, env vars, ports, open questions for IT), `deploy/helm/arp/README.md` (the chart's rules and known limits), `deploy/helm/values-production.example.yaml` (the one production values file; keeps passing `helm lint` and `helm template`) |
| Contracts | `docs/api/platform-api.openapi.yaml`, `simulator-service.openapi.yaml`, `sandbox-manager.openapi.yaml`; regenerate types with `npm run generate` |
| Learnings from earlier sessions | `.trail/learnings/*.md`: plain Markdown, one finding per file, dated. Read the ones whose names match your area (`grep -l -i sandbox .trail/learnings/*`); the `trail` tool is optional (`docs/agents/trail-code.md`) |
| Git rules | `docs/agents/version-control.md`, especially › Moving into the company |
| How to run each suite | `README.md` (sections per ticket, for example › Sandbox Manager and AC-13) |

## 3. Your tickets, in order

Work them in this order: 06, 07, 39, 04 (Product Owner, 2026-12-13); 05 whenever the company answers. All five are
`needs-info` today: each waits on a company answer or approval. If the next ticket is blocked on an answer, ask the
person directing you before taking a later one.

The recipe-loop tickets (section 3.6, Product Owner, 2026-12-23) come on top: 13 and 15 are `ready-for-agent` and need
no company answer, so they are what you take while the ticket in the order above is blocked (ask first, as above); 14
waits on the company's answers and on 13.

Record each answer in the ticket's `## Comments` before building on it: the decision, the provisioning status, and a
reference to where the details live in the company-approved system. Bucket names, S3 paths, hostnames, credentials
and vendor recordings never go in Git (section 5).

### 3.1 Ticket 06: production sandbox runtime (gate G1, RA-01 C8)

[`.scratch/phase-6/issues/06-production-sandbox-runtime.md`](../../.scratch/phase-6/issues/06-production-sandbox-runtime.md).
First, because RA-01 expires on real data: its acceptance covers only local Compose and CI with synthetic data, and
ends at the earliest of Phase 6 deployment work, any non-synthetic data, or 2027-05-13; on expiry sandbox execution
must be off (security-boundaries.md › RA-01, Expiry). The deploy guide therefore requires
`python.PYTHON_EXECUTION_ENABLED: "false"` in every company install until 06 is done (deploy-guide.md › What doesn't
work yet).

- **Decided:** the Sandbox Manager (`apps/sandbox-manager`) is the only component that talks to a container runtime,
  and only the job-worker talks to it (ADR-016; conventions › Sandbox). It holds no platform credentials (env
  allowlist, RA-01 C3). The guarantees any runtime must keep: no network, read-only inputs, size-capped outputs,
  CPU/memory/time limits, and deadline kills that are final once sent (ticket 06; MVP ticket 50; conventions › Clocks).
  The chart deploys without the manager today (chart README › Known limits).
- **Open:** the runtime. Candidates to bring to IT, not decided: a dedicated node pool with a sandboxed RuntimeClass
  (gVisor or Kata Containers) with the manager creating Pods or Jobs through the Kubernetes API, or a separate sandbox
  host outside the cluster (ticket 06; RA-01 closure criterion 1). Also open: where CI pushes the sandbox image and how
  its digest reaches `SANDBOX_IMAGE`, and the limit values for the CPU nodes (deployment.md › Open questions 6).
- **Read first:** security-boundaries.md §4 and §8 (RA-01, its controls C1–C8, closure criteria, review log);
  ADR-016; `docs/api/sandbox-manager.openapi.yaml`; deployment.md › sandbox-manager; README › Sandbox Manager and
  AC-13; ticket 50 and `docs/audits/2026-12-08-clock-comparison-audit.md`.
- **Your part:** the ADR draft (ADR-025), the manager changes, the tests, and the chart's Sandbox Manager behind a
  value. People decide the runtime and IT signs it off (section 6).
- **The suites target Docker today.** `npm test -w @arp/sandbox-manager` (`ac13-sandbox-security.test.ts`,
  `kill-latency.test.ts`), `apps/api/test/python-sandbox.test.ts`, `tests/e2e/python-real.spec.ts`,
  `apps/api/test/python-interruption.test.ts` and `apps/api/scripts/compose-python-sigkill.sh` all start the
  Docker/Compose manager; `SANDBOX_TESTS_REQUIRED=1` only turns a skip into a failure. Making the suites and their
  harness run against the new runtime is part of 06.
- **Done when** (gate G1 and RA-01 closure, security-boundaries.md › RA-01 › Closure criteria), all of:
  - IT has approved the runtime in the ADR.
  - Inputs and outputs are staged into and out of the sandbox by a Kubernetes mechanism with no sandbox network (G1;
    today's mechanism is security-boundaries.md §4.2).
  - No platform component keeps a host-root-equivalent capability, such as a container-engine socket (closure
    criterion 2).
  - Evidence that AC-13, the sandbox parts of AC-15 and AC-16 (including (b)–(d), at Compose level today) ran **against
    the IT-approved runtime** and passed, not against Docker.
  - IT's sign-off and that evidence are recorded in the RA-01 review log, and the risk owner marks RA-01 **Closed**.
  - Until then, Python stays off in every company install (`python.PYTHON_EXECUTION_ENABLED: "false"`).

### 3.2 Ticket 07: punderfill adapter (gate G3)

[`.scratch/phase-6/issues/07-punderfill-adapter.md`](../../.scratch/phase-6/issues/07-punderfill-adapter.md). The full
brief is the [punderfill adapter handoff](punderfill-adapter-handoff.md).

- **Decided:** a second implementation of the `Simulator` interface in the job-worker, which translates the vendor's
  HTTP and S3 protocol; nothing else in the platform changes except the platform changes the brief names (ADR-024;
  conventions › Simulations). Only the job-worker reaches the simulator.
- **Open:** everything in the brief's §8: the vendor's answers to its §5, the bundle/punderfill agreement (ticket 35),
  `SIMULATION_TIMEOUT_S`, `Retry-After`, and approval of the platform changes (lint boundary for the vendor-bucket
  client, backend selector, the `SIMULATOR_TOKEN` check). Company IT: the punderfill NetworkPolicy, the S3 buckets and
  IAM (deployment.md › Open questions 5, 7).
- **Read first:** the brief, all of it; ADR-024; `docs/api/simulator-service.openapi.yaml`.
- **Done when:**
  - AC-14 passes against recorded punderfill responses in the company environment (brief §6), and the mock contract
    suite still passes (README › Mock Simulator contract tests AC-14).
  - The chart's punderfill egress NetworkPolicy is on with the real address.
  - punderfill's operator confirms that punderfill's own ingress policy admits only the job-worker. It has no auth, so
    that NetworkPolicy is its only boundary; it lives in punderfill's namespace, with its owner (chart README ›
    NetworkPolicies; deployment.md › Open questions 5).
  - Evidence that the vendor S3 buckets and the job-worker's access to them are in place and work (ticket 07, third
    checkbox), recorded as a reference to the company system, not as names or paths.
  - Recordings stay in company-approved tools (section 5).

### 3.3 MVP ticket 39: company LLM gateway through LiteLLM (gate G7)

[`.scratch/mvp/issues/39-company-llm-gateway-litellm.md`](../../.scratch/mvp/issues/39-company-llm-gateway-litellm.md).

- **Decided:** the gateway is OpenAI-compatible, reached through LiteLLM, and needs one extra HTTP header (Product
  Owner, 2026-11-14). Register it as a catalogue model with `pi_model.api: "openai-completions"` and its origin in
  `MODEL_ENDPOINT_ALLOWLIST`. Extra headers get their own field (for example `request_headers`), because
  `validatePiModel` refuses `pi_model.headers`; secret values resolve like `secret_ref` (`env:MODEL_SECRET_*`) and are
  never returned or logged (ticket 39).
- **Open:** the gateway URL, the header name, whether its value is a secret, and the agent-worker egress rule (ticket
  39 Comments; deployment.md › Open questions 4).
- **Read first:** README › Models and agent configuration; ADR-014; `apps/api/test/agent-config.test.ts` (it already
  runs a fake OpenAI-compatible gateway on localhost).
- **Done when:** the ticket's checkboxes, proven in `agent-config.test.ts` (AC-02: the header arrives; its secret value
  appears in no response, row, event or log; no fallback to a public provider with the allowlist set), and the full
  API suite passes. Optional: an opt-in live test like `apps/api/test/live-google.test.ts`.

### 3.4 Ticket 04: company SSO in place of dev auth (gate G4)

[`.scratch/phase-6/issues/04-oidc-sso.md`](../../.scratch/phase-6/issues/04-oidc-sso.md). Without it the API can't
start outside local/ci (deploy-guide.md › What doesn't work yet).

- **Decided:** the seam (`Authenticator` in `apps/api/src/identity/dev-auth.ts`, called by one `onRequest` hook for
  every `/api/v1` route), so routes see only `req.principal`. Either shape adds an authenticator and shares the
  just-in-time provisioning (`findOrProvisionUser`, today private to dev auth). The content origin stays cookie-free
  (ADR-017). Dev auth stays local/ci only.
- **Open:** the shape, which decides most of the work (ticket 04):
  - **A. The app does OIDC itself** (Authorization Code with PKCE, sessions in the API): `AUTH_MODE=oidc` and its
    settings, login/callback/logout routes outside the authenticated scope, the `arp_session` cookie, CSRF (SameSite
    plus an Origin check against `APP_ORIGIN`), provisioning keyed by `oidc:<sub>`, a sign-in path in the web app on
    401 (deployment.md › Auth: replacing dev auth with OIDC).
  - **B. A company login proxy in front of the ingress** (for example oauth2-proxy) passes the user in headers: the
    authenticator trusts those headers only from the company proxy, plus the same provisioning.
  - Also open: the provider, the stable user-ID claim, display name, the Platform Admin group, token lifetimes, logout
    propagation (deployment.md › Open questions 1; F-29).
- **Read first:** ticket 04; deployment.md › Auth; ADR-007 and ADR-017; conventions › Roles and audit events.
- **Done when:** an ADR records the chosen shape (version-control.md › Moving into the company, step 4); it is built
  and tested; the chart gains the auth values and the guide loses its "no SSO" limit (ticket 04). No AC names SSO, so
  add a test of the chosen boundary: for B, an identity header supplied directly (not by the proxy) is refused; for
  A, the OIDC flow (login, callback, session, logout, CSRF refusal). Keep passing the suites that guard auth today:
  `apps/api/test/startup.test.ts` (dev auth refused outside local/ci, AC-12), `role-matrix.test.ts` (AC-01),
  `grants.test.ts`, `python.test.ts` and `content.test.ts` (AC-17; implementation-plan.md › Phase 5 exit table), and
  the full API suite. The real-backend E2E (`npm run test:e2e:real`) forces `AUTH_MODE=dev`
  (`playwright.real-backend.config.ts`), so as it stands it proves neither shape.

### 3.5 Ticket 05: build, test and push in the company CI (gate G2)

[`.scratch/phase-6/issues/05-company-ci-pipeline.md`](../../.scratch/phase-6/issues/05-company-ci-pipeline.md).
Whenever the company answers; nothing else waits on it.

- **Decided:** every Dockerfile builds from the repository root (deployment.md › Building from a clean checkout).
  The four release images take `BASE_IMAGE`; the three Node images (api, web, sandbox-manager) also take
  `NPM_REGISTRY`, and the sandbox image takes `PIP_INDEX_URL` (deploy-guide.md › Build the images). The Mock
  Simulator's base is fixed; it is never deployed. CI is Azure now, GitLab later (R-22).
- **Open:** a standard company pipeline or our own; the registry path and image naming; the npm and PyPI mirrors; a
  runner with a container engine for AC-13; how the sandbox image digest reaches `SANDBOX_IMAGE` (ticket 05;
  deployment.md › Open questions 2, 6).
- **Read first:** ticket 05; deployment.md › Images; README › Sandbox Manager and AC-13 › What CI needs; the two
  existing workflows, `.github/workflows/sandbox-security.yml` and `.github/workflows/simulator-contract.yml`.
- **Done when:** the company CI builds, tests and pushes the images, and AC-13 passes there on the **configured
  Compose runtime** with `SANDBOX_TESTS_REQUIRED=1` (gate G2, RA-01 C7 on the company CI). Once 06 has made the suites
  run on the production runtime, CI runs that too; a production-runtime run alone doesn't meet G2.

### 3.6 Tickets 13–15: the recipe loop (ADR-026, Proposed)

The goal (Product Owner, 2026-12-23): from a layout, propose recipes, simulate them, analyse the results and propose
better recipes, round after round, with the algorithm that picks the next recipes replaceable. A fitness review on
2026-12-23 found the platform does one round through chat, but not the loop. These tickets were left to you because
they depend on the real simulator and on how engineers actually use the platform. ADR-026 is **Proposed**: confirm it
with the Product Owner, and record the decision, before building on its parts that the tickets mark open.

What the review found (each verified in the code on 2026-12-23; re-check before relying on it):

| Gap | Where | Ticket |
|---|---|---|
| A simulation outlives the agent's turn: `run_simulation` returns at once, the agent can only poll, and nothing restarts it when results arrive, so a person must type "continue" every round | `apps/api/src/simulation/tools.ts`; `Chat.sendMessage` in `apps/api/src/chat/chat.ts` is the only way a run starts | 13 |
| No limit on a run's tool calls, turns or time; the agent configuration's `limits` holds only `python.job_timeout_s` | `apps/api/src/agent-config/schema.ts`; `apps/api/src/agent-worker/runner.ts` | 15 |
| The next-recipe algorithm is not a concept: today it is whatever the model does with the skill text | `apps/api/domain-bundles/underfill/` | 14 |
| No recipe format: nothing validates a recipe; the Mock Simulator treats it as opaque bytes it hashes | `apps/mock-simulator/`; ticket 35 | 14, 35 |
| No engineer approval of a generated recipe, though the domain requires one | ticket 35 Comments (2026-11-19) | 14 |
| A long loop in one chat ends at the context window (ADR-019, fail-fast), so the history must live in Workbench files, not the transcript | ADR-019 | 13, 14 |

- **Ticket 13: continue after simulations.** [`13-continue-after-simulations.md`](../../.scratch/phase-6/issues/13-continue-after-simulations.md).
  Platform-only: it builds and tests against the Mock Simulator, no company answer needed; verify it once more with
  the punderfill adapter (07) when that exists, because real run times are what it is for. The ticket holds the
  behaviour, the defaults and three Product Owner questions (always on or per workbench; chain cap 5; continue after a
  cancelled run).
- **Ticket 15: run limits.** [`15-agent-run-limits.md`](../../.scratch/phase-6/issues/15-agent-run-limits.md). Do it
  with or before 13: automatic runs spend tokens with no one watching. The default values are the Product Owner's.
- **Ticket 14: the optimisation loop.** [`14-recipe-optimization-loop.md`](../../.scratch/phase-6/issues/14-recipe-optimization-loop.md).
  Known (Product Owner, 2026-12-23): the algorithm comes from inside the company and is company IP; it proposes a
  batch of recipes per round; a recipe is a `.csv` file; it runs on the company's Kubernetes with GPU. Open, and
  decisive: whether it is **knowledge** (rules and judgement, so a skill, and the loop is ticket 13) or **a program**
  (a service behind a platform-owned contract with a Mock Optimizer and an adapter, the same pattern as the
  Simulator in ADR-024 and ticket 07). The ticket lists the questions for the company and the checklist for each
  shape. Read the real simulator's inputs and outputs before you design the recipe CSV schema and the score.
- **Confidentiality.** Real recipes and the algorithm are company IP: they never go in Git outside the company, in
  fixtures or in Comments (section 5). Real recipes reaching the model need the company's approval of the model
  gateway for that data (39, G7), and any non-synthetic data ends RA-01's acceptance (06, G1).
- **Read first:** ADR-026 and ADR-024; the three tickets; ticket 35 and its Comments; `docs/conventions.md` ›
  Simulations and › Built-in Domain Bundles.

## 4. Pending company IT confirmation (待公司 IT 確認)

Two items the Product Owner is asking company IT about (ticket 08 Comments, 2026-12-13). Don't decide them; build on
them only once the answer is recorded in a ticket.

- **Ingress controller — pending company IT confirmation (待公司 IT 確認).** Not chosen. Don't use ingress-nginx: its
  repository was archived in March 2026; the chart was only verified with it (ticket 02). Whatever IT picks must meet
  the conditions in deploy-guide.md › Ingress controller: request bodies of at least 64 MiB, no buffering of uploads or
  of `text/event-stream` responses, idle and request timeouts long enough for event streams and 50 MiB uploads, and
  access logs that don't keep the tokens in `/p/<token>` and `/api/v1/downloads/<token>`. The chart needs no template
  change: controller settings are annotation values, and `networkPolicy.ingressController` must select the new
  controller's pods (same section).
- **Database TLS from an internal CA — pending company IT confirmation (待公司 IT 確認).** No chart change now. If the
  company database's certificate is issued by an internal CA, add an optional CA-file mount to the chart once you have
  the company root certificate, used through `sslrootcert=` in `DATABASE_URL` or `NODE_EXTRA_CA_CERTS`
  (deploy-guide.md › Create the Secrets). Until then the pods trust only Node's built-in CA list.

Other company questions already recorded in the repository (answers go into the ticket named):

| Question | Ticket or gate | Source |
|---|---|---|
| SSO shape A or B, provider, claims, lifetimes, logout | 04, G4 | ticket 04; deployment.md › Open questions 1 |
| Standard pipeline or our own; registry, image names, npm and PyPI mirrors; a CI runner with a container engine | 05, G2, G8 | ticket 05; deployment.md › Open questions 2, 6 |
| LiteLLM gateway URL, header name, whether the value is a secret; agent-worker egress | 39, G7 | ticket 39; deployment.md › Open questions 4 |
| Production sandbox runtime and its approval path; CPU-node limit values; sandbox image digest | 06, G1 | ticket 06; deployment.md › Open questions 6 |
| punderfill NetworkPolicy, S3 buckets and IAM; the vendor's answers | 07, G3 | adapter handoff §8; deployment.md › Open questions 5 |
| App and content domains on different registrable domains, TLS for both (D-08) | G6 | deployment.md › Open questions 3; spec D-08 |
| Provider attribution policy, `AGENT_PROVIDER_ATTRIBUTION` (D-01; `none` in the example values) | G5 | spec D-01; `values-production.example.yaml` |
| Managed PostgreSQL 17 with backups and PITR, Redis 7, S3 with the multipart lifecycle rule; secret delivery; S3 by workload identity or static keys | G8 | deployment.md › Open questions 7 |
| Whether outside Git history is allowed, must be scanned, or needs company author identities | the move | version-control.md › Moving into the company; deploy-guide.md › Moving the repository into company Git |
| The recipe algorithm: rules (a skill) or a program (a service); its inputs, state, batch size, deployment and licence; the recipe CSV schema; the objective; stopping rules | 14 | ticket 14 › Questions for the company |
| Whether real recipes (company IP) may reach the model through the gateway | 14, 39, G7 | ADR-026 › Confidentiality |

Not yours, but they gate production too: ticket 35 (underfill content, G9), the staging fallback F-05/F-51 (G10), and
the Phase 5 limits to accept or close (G11).

## 5. Working rules

- **One ticket, one branch, one PR** (version-control.md › Moving into the company, step 3). Name the branch after the
  ticket; keep the PR small.
- **A person reviews and merges.** Open a PR when the person directing you asks for one (version-control.md ›
  Branches). The Product Owner merges (version-control.md › Branches); if the Product Owner hands that to someone else, record
  it here first. You never merge and never push to `main`.
- **Run the ticket's named suites before the PR** (section 3), plus `npm run typecheck`, `npm run lint` and the tests
  nearest your change; put the commands and pass counts in the ticket's `## Comments`.
- **Finish a ticket in one commit on its branch:** code, tests, the ticket with its boxes ticked, its Comments and
  `Status: done`, and the `.scratch/mvp/handoff.md` rewrite (version-control.md › Commits; message
  `feat|fix|docs|test(<area>): <what> (<ticket>)`). That commit goes into the PR. Review fixes go into the same commit
  (version-control.md › Commits): amend it and push your own ticket branch with `--force-with-lease`, never `main` or
  a branch someone else works on. If review rejects the work, the PR isn't merged, so `Status: done` never reaches
  `main`.
- **Record changes of direction as ADRs** (SSO, the sandbox runtime, the punderfill adapter), and mark a replaced ADR
  "Superseded in part by ADR-NNN" (version-control.md › Moving into the company, step 4).
- **Keep secrets and vendor data out of Git:** no secrets (keys, tokens, `.env`), no real punderfill responses, no S3
  bucket names or paths. Recordings and company-only tests stay in company-approved tools (ADR-024;
  version-control.md › Commits). The chart references Secrets by name only.
- **Commit only your own paths** (`git commit -- <paths>`), and never rewrite merged history: tickets cite commit
  hashes.

## 6. Hard limits

- **Production changes go through CI after review.** Run `kubectl` and `helm` only against the local kind cluster
  (`deploy/kind/`, deploy-guide.md › Rehearse on kind), never against a production cluster.
- **People approve security decisions.** For 06 you write the ADR draft, the code and the tests; IT signs off the
  runtime and the Product Owner records it in the RA-01 review log. The same holds for any change to a guarantee in
  security-boundaries.md.
- **Dev auth stays in local and ci.** `AUTH_MODE=dev` is refused elsewhere by the API and the chart; keep both guards
  (security-boundaries.md §7).
- **A failing sandbox test means the runtime is wrong, not the test.** Keep every AC-13 guarantee (no network, no
  credentials, read-only inputs, capped outputs, limits, final deadline kills); a test you can't pass goes back to
  the ticket as a finding for people to decide.
- **When the docs don't answer a decision, stop and ask** in the ticket's `## Comments` rather than guess.
