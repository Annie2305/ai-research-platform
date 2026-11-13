# 04: Result Viewer: isolated previews and PDF

**What to build:** HTML and SVG render statically from the content origin in a fully sandboxed iframe; PNG and JPEG render from the content origin; PDF renders in-app with document scripting disabled. File bytes from the API origin are only ever downloads (PR-4.1, PR-4.3, ADR-010, ADR-017, AC-05).

**Blocked by:** 03 Result Viewer: tabs and editable text formats

**Status:** ready-for-agent

- [ ] HTML and SVG previews load from content-origin preview URLs in an iframe with no sandbox allowances
- [ ] PNG and JPEG previews load from the content origin; HTML disguised as PNG is refused for preview
- [ ] PDF renders with scripting disabled
- [ ] E2E: for every AC-05 hostile fixture, no script executes (marker never appears), no top-level navigation, form submission or popup occurs
- [ ] E2E: navigating directly to API content URLs for the HTML and SVG fixtures downloads rather than renders
- [ ] HTML source can be edited and saved as a new version; the preview stays static
