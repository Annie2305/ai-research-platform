# 04: Result Viewer: isolated previews and PDF

**What to build:** HTML and SVG render statically from the content origin in a fully sandboxed iframe; PNG and JPEG render from the content origin; PDF renders in-app with document scripting disabled. File bytes from the API origin are only ever downloads (PR-4.1, PR-4.3, ADR-010, ADR-017, AC-05).

**Blocked by:** 03 Result Viewer: tabs and editable text formats

**Status:** ready-for-agent

- [x] HTML and SVG previews load from content-origin preview URLs in an iframe with no sandbox allowances
- [x] PNG and JPEG previews load from the content origin; HTML disguised as PNG is refused for preview
- [x] PDF renders with scripting disabled
- [x] E2E: for every AC-05 hostile fixture, no script executes (marker never appears), no top-level navigation, form submission or popup occurs
- [x] E2E: navigating directly to API content URLs for the HTML and SVG fixtures downloads rather than renders
- [x] HTML source can be edited and saved as a new version; the preview stays static

## Comments

**2026-11-14 (complete):** Every acceptance check passes.

- HTML and SVG: `POST …/preview-token` → content-origin URL in `<iframe sandbox="">` (no allowances) with `referrerPolicy="no-referrer"`. Never inlined. With unsaved HTML edits the preview keeps showing the saved version and says so; after a save it loads a fresh token for the new version.
- PNG and JPEG: content-origin `<img>`. `disguised.png` is sniffed as `application/octet-stream`, so the viewer offers a download only and never asks for a token.
- PDF: `pdfjs-dist` 6.4.299 (pinned; released 2026-10-03; runtime `npm audit` 0 vulnerabilities), rendered to canvas. The PDF.js scripting sandbox is never loaded, XFA is off, and PDF.js 6 has no eval path. The worker is bundled from the app's own origin (`new Worker(new URL(…, import.meta.url))`), so it fits `script-src 'self'`.
- New seed fixtures: `/reports/summary.pdf` and `/reports/hostile.pdf` (OpenAction runs `app.alert` and `submitForm`), built without dependencies by `makePdf` in `seed.ts`. There is no JPEG fixture: JPEG uses the same `<img>` path as PNG, and its magic-byte check is in the mock's `sniffMediaType`.
- E2E (`tests/e2e/previews.spec.ts`, 7 tests): for hostile HTML, hostile SVG, disguised PNG and hostile PDF, no marker in the app title, no `postMessage`, no dialog, no popup, no request to `example.invalid`, no main-frame navigation, and no marker inside the frame's own document. The HTML test clicks the fixture's form submit and its top-navigating link. Direct navigation to the API content URLs for HTML and SVG produces downloads. The Markdown fixture is covered in `result-viewer.spec.ts`.
- Checks: typecheck exit 0, `npm test` 33/33, `npm run test:e2e` 42/42.
- Note for local preview: the mock content origin sends `frame-ancestors $APP_ORIGIN`, so start the mock with `APP_ORIGIN` set to the web app's origin when it isn't `http://localhost:3000`.
