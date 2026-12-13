# 10: An upload the API refuses early reaches the browser as that refusal, not 502

**What to build:** The web app's same-origin proxy (`apps/web/app/api/[...path]/route.ts`) streams request bodies to the API (`duplex: "half"`). When the API answers before reading the whole body (401/403/404 from the access check, 409, 413, 415, 422 from a bad path or field, 503 `staging_capacity_exceeded`) and closes the connection, undici's `fetch` can fail while still writing the body (EPIPE / `ECONNRESET` / "other side closed"). The proxy then answers 502 "The platform API is unreachable", so the user sees a vague, retryable error instead of the refusal, and `uploadFailure` (`apps/web/lib/uploads.ts`) offers a Retry that will fail the same way.

Source: `/ponytail-audit` of 2026-12-13, finding 1 (Product Owner approved ticketing it, 2026-12-13).

**Blocked by:** 09 (same error handler; avoid conflicting edits)

**Status:** ready-for-agent

- [ ] Reproduce first, with a test that fails before the fix: a multipart upload of several MiB through the proxy to a real API process, refused early (for example an unknown workbench → 404, or a file name the API rejects → 422), answers 502 today. Record the error the proxy logged. If it can't be reproduced (Node and undici may already drain), say so with the evidence and stop there: the ticket then closes as "not a bug", with the test kept as a guard.
- [ ] Fix where the cause is. Preferred: the API reads and discards the rest of a refused upload's body (bounded by the upload limit, `UPLOAD_LIMIT_BYTES` plus multipart overhead; past it, close as now) before or while sending the early answer, so the client gets the status. If the proxy needs a change too (for example returning the upstream response it already received when the body write fails afterwards), keep its existing rules: no raw path, URL or error text in logs (security-boundaries §7), 502 only when the API really couldn't be reached.
- [ ] Tests: the reproduction above now gives the API's own status and envelope through the proxy, for at least 404 and 422 and 413 (a body over the limit). A body that is refused and then keeps streaming past the bound still ends without hanging. An unreachable API still gives 502.
- [ ] The browser sees the specific message: `uploadFailure` already maps these statuses. Check one case end to end (Playwright or the kind cluster) and record it.
- [ ] `docs/conventions.md`: the Upload feedback or proxy row says a refused upload's body is drained up to the bound.

## Comments
