# 17: Content origin, safe byte serving, preview and download tokens

**What to build:** The real API serves file bytes only as safe attachments, previews come only from a separate content origin via re-authorised tokens, and download links are single-use and bound to user and version (ADR-017, AC-05).

**Blocked by:** 15 Unified File Storage tracer bullet

**Status:** ready-for-agent

- [ ] Every API-origin byte response is an attachment with nosniff and sandbox CSP; active types are served as octet-stream
- [ ] Content-origin previews use script-free sandbox CSP and are re-authorised on every fetch
- [ ] Download links are single-use, user and version bound, and re-authorised at redemption
- [ ] The full AC-05 E2E suite passes against the real backend
