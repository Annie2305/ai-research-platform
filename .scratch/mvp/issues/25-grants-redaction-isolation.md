# 25: Read-only grants, revocation, lineage redaction

**What to build:** Owners share files or folders read-only with users or workbenches; revocation takes effect at the next access check on every path; lineage across a workbench boundary shows only redacted references (ADR-009, ADR-020, AC-11, AC-17).

**Blocked by:** 24 Role-matrix enforcement and audit events

**Status:** ready-for-agent

- [ ] A folder grant covers files added later; only `read` on files or folders can be granted
- [ ] Writes to shared resources are rejected with `forbidden` on every path
- [ ] After revocation the next access fails on API, tools, search, previews, download links and queued jobs (`access_revoked`); nothing is deleted
- [ ] Without a grant, every path returns `not_found`
- [ ] Cross-workbench lineage nodes are redacted: no ID, name, path, content, checksum or timestamp; keys differ per viewer workbench

## Also fix while here (audit 2026-11-16)

- [ ] Load lineage graphs level by level in bulk instead of one query per node and edge list. See [audit #10](../../../docs/audits/2026-11-16-ponytail-audit.md#10-a-lineage-request-can-run-up-to-about-1000-small-queries).
