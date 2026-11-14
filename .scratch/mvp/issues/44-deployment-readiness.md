# 44: Deployment readiness: web image, company CI builds, Kubernetes notes

**What to build:** The Product Owner confirmed the production target on 2026-11-14:
- Production runs on the **company's Kubernetes**.
- Images are **built by the company's CI/CD from source**. Nobody hands over prebuilt images.
- SSO is **probably OIDC** (not confirmed yet; this is pending finding F-29).

Phase 6 (Helm, production secrets, SSO) stays post-MVP. This ticket only removes what would block a source build in company CI later, and puts the whole app, including the web UI, in one `docker compose up`.

**Blocked by:** None

**Status:** ready-for-agent

- [ ] `apps/web/Dockerfile`: a multi-stage build using Next.js `output: "standalone"`, a pinned `node:*-bookworm-slim` base (the same Node line as `apps/api/Dockerfile`), running as a non-root user. No network access at runtime. It respects AP-06: no `next/font/google` and no fetches at build time other than the npm install.
- [ ] Add a `web` service to `compose.yaml`, wired to `api` and the content origin through environment variables only (`PLATFORM_API_URL`, `NEXT_PUBLIC_CONTENT_ORIGIN`, …). `docker compose up --build` serves the full app, and a browser can log in with dev auth, open a workbench and chat.
- [ ] Both Dockerfiles take build args `BASE_IMAGE` and `NPM_REGISTRY`. The defaults keep today's behaviour. They let company CI build from its internal image registry and npm mirror. `npm ci` always uses the committed lockfile.
- [ ] Write `docs/architecture/deployment.md` (short): the images and what each runs, build commands from a clean checkout, every required environment variable (marking which are secrets), ports, health checks (`/healthz`), how migrations run (the `migrate` one-shot job, which on Kubernetes becomes a Job or an init step), and the stateful dependencies (PostgreSQL, Redis, S3), which company IT will most likely provide as managed services.
- [ ] Record the open questions for company IT in that document: the OIDC provider and its claims (user ID, display name, groups for platform admin), the internal registry and mirror URLs, the ingress and domain for the app and for the separate content origin (ADR-017 needs a second origin), egress rules to the LiteLLM gateway (ticket 39), and the approval path for the sandbox runtime (Phase 6, RA-01).
- [ ] Don't implement OIDC, Helm charts or Kubernetes manifests here. Keep the auth code's seam such that dev auth (AR-13.2) can later be swapped for OIDC (Authorization Code with PKCE, sessions handled by the API) without changing routes. Note in `deployment.md` any place where it couldn't be swapped that way.

## Comments
