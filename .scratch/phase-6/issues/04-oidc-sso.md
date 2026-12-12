# 04: Company SSO in place of dev auth

**What to build:** A production authenticator, so the API can start outside local/ci. The seam and the places that need more than swapping it are in `docs/architecture/deployment.md` › Auth: replacing dev auth with OIDC.

**Blocked by:** company answers

**Status:** needs-info

Product Owner, 2026-12-13: the company's approach is unknown, so this waits. Two shapes are possible, and the answer decides most of the work:
- **A. The app connects to the identity provider itself** (OIDC Authorization Code with PKCE, sessions in the API): `AUTH_MODE=oidc`, login/callback/logout routes outside the authenticated scope, the `arp_session` cookie, CSRF (SameSite plus an Origin check against `APP_ORIGIN`), shared just-in-time provisioning keyed by `oidc:<sub>`, a sign-in path in the web app on 401.
- **B. A company login proxy in front of the ingress** (for example oauth2-proxy) passes the user in trusted headers: an authenticator that accepts those headers only from the proxy, plus the same provisioning.

Questions for the company (deployment.md › Open questions 1): A or B; the provider (Microsoft Entra ID is likely, since CI is Azure); which claim is the stable user ID (with Entra ID, `oid` rather than the per-app `sub`, if the platform ever spans apps); display name; the group that grants Platform Admin; token lifetimes; logout propagation.

- [ ] Questions answered and recorded here
- [ ] An ADR for the chosen shape (version-control.md › Moving into the company, step 4)
- [ ] Built and tested; the chart (01) gains the auth values; the guide (03) loses its "no SSO" limit

## Comments
