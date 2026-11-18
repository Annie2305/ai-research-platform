# 47: Streamed and ranged file reads and writes

**What to build:** File bytes move through the API without whole-file copies in memory, and reads fetch only the bytes asked for. One design change in the storage module (streaming writes with hashing, metadata-first authorisation, ranged reads) closes four findings of the [2026-11-16 audit](../../../docs/audits/2026-11-16-ponytail-audit.md). Do it before ticket 22: simulation outputs are saved through these paths and can be large.

**Blocked by:** 46 Phase 3 hardening (same files; keep the diffs separate)

**Status:** ready-for-agent

- [ ] A 50 MB upload does not hold several full copies in memory: the body is streamed to its placement while hashed, and the stored object is verified without loading it fully (ADR-003 still holds: verified before the metadata commits). Measure peak memory before and after and record it. See [audit #2](../../../docs/audits/2026-11-16-ponytail-audit.md#2-large-uploads-hold-several-copies-of-the-file-in-memory).
- [ ] `read_file` fetches only the requested byte range for packed and standalone versions; integrity is still verified at least once per version per run (AR-8.10, AR-8.16 — say in the ticket how). See [audit #6](../../../docs/audits/2026-11-16-ponytail-audit.md#6-the-agent-re-downloads-the-whole-file-for-every-64-kb-it-reads).
- [ ] Issuing a preview token or download link authorises from metadata and reads at most the image signature bytes. See [audit #7](../../../docs/audits/2026-11-16-ponytail-audit.md#7-making-a-preview-link-or-download-link-reads-the-whole-file).
- [ ] `Range` on version content either works (206, correct headers, still an attachment) or is removed from the contract; decide with the Product Owner if unclear. See [audit #8](../../../docs/audits/2026-11-16-ponytail-audit.md#8-the-contract-promises-range-downloads-and-the-api-ignores-them).
- [ ] AC-06, AC-07 and AC-08 evidence still passes (fault injection at every step, the SIGKILL tests, the API suite on S3); record evidence and update the audit's Status and the handoff.
