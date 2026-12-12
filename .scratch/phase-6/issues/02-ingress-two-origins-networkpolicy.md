# 02: Ingress for both origins, and NetworkPolicies

**What to build:** Expose the platform through two Ingresses and limit pod-to-pod traffic. ADR-017 and security-boundaries §5.1 need the **content origin** on a different registrable domain from the **app origin**, so the session cookie never reaches previews. Both hostnames, TLS secrets and the ingress class are values; the company's domains come later (G6, G8).

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Ingress for the app origin → web:3000. Request bodies of at least 50 MiB plus multipart overhead. No buffering of `text/event-stream` (`/api/v1/agent-runs/{id}/events`). Annotations are values with defaults for ingress-nginx, because the company's controller is unknown.
- [ ] Ingress for the content origin → api:8081, only `/p/` and `/healthz`.
- [ ] `values.schema.json` refuses the same host for both origins, and `APP_ORIGIN`/`CONTENT_ORIGIN`/`NEXT_PUBLIC_CONTENT_ORIGIN` are derived from the Ingress hosts so they can't drift.
- [ ] NetworkPolicies, switchable by a value: default deny ingress; web reachable from the ingress controller; api 8080 only from web; api 8081 only from the ingress controller; the workers accept nothing. Egress rules for the database, Redis, S3 and the model gateway are values (their addresses are company answers).
- [ ] A placeholder for the punderfill rule: only the job-worker may reach it (ticket 07, ADR-024). Off until the address is known.
- [ ] Verified on the kind cluster from ticket 01 with an ingress controller and a CNI that enforces NetworkPolicy: both hosts answer (through `/etc/hosts` or `curl --resolve`), a 48 MiB upload passes, a run's event stream arrives incrementally, and a pod outside the allowed set can't reach api:8080.

## Comments

- **2026-12-13, Product Owner:** go-ahead to do 02 right after 01, then a `/ponytail-audit` of the codebase.
