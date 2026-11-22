# 44: Deployment readiness: web image, company CI builds, Kubernetes notes

**What to build:** The Product Owner confirmed the production target on 2026-11-14:
- Production runs on the **company's Kubernetes**.
- Images are **built by the company's CI/CD from source**. Nobody hands over prebuilt images.
- SSO is **probably OIDC** (not confirmed yet; this is pending finding F-29).

Phase 6 (Helm, production secrets, SSO) stays post-MVP. This ticket only removes what would block a source build in company CI later, and puts the whole app, including the web UI, in one `docker compose up`.

**Blocked by:** None

**Status:** done

- [x] `apps/web/Dockerfile`: a multi-stage build using Next.js `output: "standalone"`, a pinned `node:*-bookworm-slim` base (the same Node line as `apps/api/Dockerfile`), running as a non-root user. No network access at runtime. It respects AP-06: no `next/font/google` and no fetches at build time other than the npm install.
- [x] Add a `web` service to `compose.yaml`, wired to `api` and the content origin through environment variables only (`PLATFORM_API_URL`, `NEXT_PUBLIC_CONTENT_ORIGIN`, …). `docker compose up --build` serves the full app, and a browser can log in with dev auth, open a workbench and chat.
- [x] Both Dockerfiles take build args `BASE_IMAGE` and `NPM_REGISTRY`. The defaults keep today's behaviour. They let company CI build from its internal image registry and npm mirror. `npm ci` always uses the committed lockfile.
- [x] Write `docs/architecture/deployment.md` (short): the images and what each runs, build commands from a clean checkout, every required environment variable (marking which are secrets), ports, health checks (`/healthz`), how migrations run (the `migrate` one-shot job, which on Kubernetes becomes a Job or an init step), and the stateful dependencies (PostgreSQL, Redis, S3), which company IT will most likely provide as managed services.
- [x] Record the open questions for company IT in that document: the OIDC provider and its claims (user ID, display name, groups for platform admin), the internal registry and mirror URLs, the ingress and domain for the app and for the separate content origin (ADR-017 needs a second origin), egress rules to the LiteLLM gateway (ticket 39), and the approval path for the sandbox runtime (Phase 6, RA-01).
- [x] Don't implement OIDC, Helm charts or Kubernetes manifests here. Keep the auth code's seam such that dev auth (AR-13.2) can later be swapped for OIDC (Authorization Code with PKCE, sessions handled by the API) without changing routes. Note in `deployment.md` any place where it couldn't be swapped that way.

## Comments

### 2026-11-21: implementation and evidence

Orchestrated: a Claude worker implemented it, a testing agent ran the suites and a Compose smoke test, and Codex `gpt-6.2-astra` reviewed it (read-only). Claude Code reached its usage limit during close-out. Codex took over the same worktree, reviewed the final changes, and reran verification.

- **Design change (accepted by the orchestrator):** the web app's `/api` proxy and page CSP no longer come from `next.config.ts`, because Next.js freezes rewrites and headers at `next build` and one image couldn't serve every environment.
  - The proxy is a runtime route handler, `apps/web/app/api/[...path]/route.ts`. It streams bodies both ways, drops hop-by-hop headers and doesn't follow redirects.
  - The CSP is set per request in `apps/web/proxy.ts`, whose matcher excludes `/api` because a Next.js proxy would buffer and cut bodies at 10 MB.
  - Both read the environment per request (`apps/web/lib/api-backend.ts`, which also holds `REAL_API_ROUTES`).
  - Convention: `docs/conventions.md` › Web runtime configuration.
- **Images:**
  - `apps/web/Dockerfile` is multi-stage, standalone output, `node:22.22.0-bookworm-slim`, `USER 1000:1000`, telemetry off. AP-06: the build succeeded with `docker run --network none`.
  - Both Dockerfiles take `BASE_IMAGE` and `NPM_REGISTRY` and run `npm ci` with the lockfile. A build through a logging npm mirror routed all 179 package downloads through it.
  - The Docker Hub `# syntax` line was removed.
- **Compose:** a `web` service configured only by environment, with a `/healthz` check. Evidence from the testing agent's smoke test, run on ports 23000/28080/28081:
  - every service healthy;
  - web `/healthz` 200;
  - `/api/v1/me` through the web origin 200;
  - a page CSP naming the runtime content origin;
  - an upload (201), then a ranged download (206);
  - a 48 MiB upload intact through the web origin (SHA-256 of the version, of a download and of the local file all equal);
  - a 60 MB upload refused with 413 by the API's 50 MiB cap, passed through unchanged.

  The worker also opened CoWoS-AP6 in Chrome, chatted with a streamed reply and previewed a PNG from the content origin with no console errors.
- **`docs/architecture/deployment.md`:**
  - the images and their commands;
  - build commands from a clean checkout;
  - ports and health checks;
  - every environment variable per service, with secrets marked (found from the code);
  - the migrate job;
  - managed PostgreSQL, Redis and S3;
  - the open questions for company IT: the OIDC provider and claims, registry and npm mirror, ingress and domains for both origins, egress to the LiteLLM gateway, the sandbox runtime (RA-01), and punderfill (a NetworkPolicy allowing only the job-worker, S3 buckets and IAM, the mock simulator being dev-only);
  - the OIDC seam, and what needs more than the swap (`AUTH_MODE`, login/callback routes outside the authenticated scope, CSRF protection for cookie sessions, provisioning, a sign-in redirect on 401).
- **Review round 1 (Codex plus the orchestrator):** fixed seven findings:
  - **Proxy logs:** the proxy logs the route pattern with a `sha256:` of any token (unlisted paths only as a hash), so a live download token is never logged.
  - **Image optimizer:** off (`images.unoptimized: true`; nothing uses `next/image`), so a single-use image download can't become a public cache entry.
  - **CSRF in `deployment.md`:** dev auth is ambient and local/CI only, the Compose ports are bound to 127.0.0.1, and CSRF/origin checks come with OIDC.
  - **`tsx`:** absolute paths in the Kubernetes commands.
  - **Proxy headers:** hop-by-hop and `Connection`-nominated headers are stripped both ways, and caller `Forwarded`/`X-Forwarded-*` headers are dropped.
  - **Content origin:** `NEXT_PUBLIC_CONTENT_ORIGIN` must be one bare origin, failing closed to `frame-src 'none'`.
  - **README:** the mixed-backend ports.
- **Review round 2** (Codex plus the orchestrator) fixed:
  - fetch errors are logged without their message (no target URL);
  - Next's own dev request log is off;
  - the content origin rejects wildcards and is normalised (case, default port);
  - the documented dev servers bind to 127.0.0.1;
  - the proxy asks the backend only for encodings Node's fetch decodes.
- **Follow-up (not this ticket):** the API's request log keeps query strings, so a token pasted into a search would be logged. This predates the ticket.
- **Known limits:**
  - `HEAD` and 206 responses through the web origin lose `Content-Length`, because the Next.js response writer drops it. Bodies and `Content-Range` are correct.
  - In Compose `MOCK_API_URL` points at the real API (there's no mock in the stack).
  - The API can't start outside local/ci until OIDC exists.
- **Final verification (Codex, 2026-11-21):**
  - `npm run typecheck` and `npm run lint` passed.
  - `npm test` passed (API 267 passed, 2 opt-in skips; mock 64, web 59, agent-runtime 38).
  - Playwright passed on both backends (mock 155/155, real 88/88). The real suite used a throwaway PostgreSQL database, Redis container and filesystem store.
  - The standalone web image built successfully, then rebuilt from a clean Next output directory with `docker run --network none`. The final image runs as `1000:1000`.
  - Isolated `docker compose up --build -d --wait` passed. The web, API and content health endpoints returned 200. The production web origin served dev identity, streamed a chat to completion, issued a byte-identical PNG preview from the separately configured content origin, and passed a 48 MiB upload/download SHA-256 check, an exact 206 byte range, and a 413 for a 60 MB upload. The isolated Compose project and its volumes were removed.
