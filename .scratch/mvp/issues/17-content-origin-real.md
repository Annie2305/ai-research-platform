# 17: Content origin, safe byte serving, preview and download tokens

**What to build:** The real API serves file bytes only as safe attachments, previews come only from a separate content origin via re-authorised tokens, and download links are single-use and bound to user and version (ADR-017, AC-05).

**Blocked by:** 15 Unified File Storage tracer bullet

**Status:** done

- [x] Every API-origin byte response is an attachment with nosniff and sandbox CSP; active types are served as octet-stream
- [x] Content-origin previews use script-free sandbox CSP and are re-authorised on every fetch
- [x] Download links are single-use, user and version bound, and re-authorised at redemption
- [x] The full AC-05 E2E suite passes against the real backend

## Also fix while here (audit 2026-11-14)

- [x] Render PDF pages incrementally instead of rendering every page up front. See [audit #6](../../../docs/archive/2026-11-14-ponytail-audit.md#6-the-pdf-preview-renders-every-page-up-front).

## Comments

2026-11-15 — Implemented on `feat/phase-3-storage` (Claude, solo).

- **Tokens (migration 0010 `access_tokens`):** 256-bit random tokens, stored only as SHA-256, bound to (user, version, purpose) with the 5-minute TTL from security-boundaries §7. `ContentTokens` (`apps/api/src/files/content.ts`) issues them after the normal read authorisation; preview issuance refuses non-isolatable types and images whose magic bytes don't match (415 `unsupported_media_type`). The job-worker purges tokens an hour after expiry.
- **Content origin:** `buildContentApp` is a second Fastify listener in the API process (`CONTENT_PORT` 8081, `CONTENT_ORIGIN`, `APP_ORIGIN`; config refuses equal app/content origins or a shared port). It serves only `GET /p/{token}`, has no authentication hook and never reads cookies; every fetch re-checks the token's expiry and re-authorises its user through `Files.read` (verified bytes), then sends the shared `contentOriginHeaders` (script-free sandbox CSP, `frame-ancestors` = app origin, nosniff, no-referrer, no-store). Failures are a bare 404 that never says why.
- **Download links:** `POST …/download-link` returns a root-relative `/api/v1/downloads/{token}` (contract 0.4.8 changes `ContentUrl.url` to `uri-reference`, adds the 404s). Redemption sits outside the authenticated v1 scope; the token is consumed atomically *before* re-authorisation, so it is single use even under concurrent redemption, and access lost after issue makes it 404. Always `sendFileBytesAsAttachment`. The mock implements the same routes; the web proxy routes them to the real API.
- **AC-05 suite on both backends:** `tests/e2e/previews.spec.ts` now uploads its own hostile fixtures (moved to the pure module `apps/mock-api/src/fixtures.ts`, shared with the mock seed) into a fresh folder, and is in the real-backend default set with the real content origin on :18091. Added: hostile Markdown, direct navigation to API content URLs *and* download links (headers + download, single use), no API calls from a preview frame, and no cookie/storage access from the sandboxed document.
- **Audit #6 (PDF):** pages are sized placeholders; an `IntersectionObserver` (1200 px margin) draws a canvas only near the viewport and releases its backing store when it scrolls away. New E2E with a 60-page PDF: fewer than 30 canvases ever hold pixels, the last page renders on scroll and page 1 is released. `makePdf` gained an optional page count.
- **Compose:** the api service publishes the content port (`ARP_CONTENT_PORT`, default 8081) with `CONTENT_ORIGIN`/`APP_ORIGIN`.

Validation:

- `npm run typecheck`, `npm run lint`: pass.
- `npm test`: api 165 passed / 1 live-provider skip (new `content.test.ts`: 4 tests; startup adds content-origin config checks and migration 0010); web 44; mock 11; agent-runtime 37.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e`: 113/113 (mock), including the 9 AC-05/preview tests.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket16 E2E_REDIS_URL=redis://127.0.0.1:56379/14 npm run test:e2e:real`: 44/44, now including the full AC-05 previews spec against the real API and content origin.
- `NEXT_DIST_DIR=.next-ticket17-build npm run build -w @arp/web`: compiled (directory removed afterwards).
- Compose smoke (`ARP_API_PORT=18190 ARP_CONTENT_PORT=18191`): preview URL on the content port returned 200 `text/html` with the sandbox CSP and nosniff.
- `DO_NOT_TRACK=1 trail check`: no conflicts.
