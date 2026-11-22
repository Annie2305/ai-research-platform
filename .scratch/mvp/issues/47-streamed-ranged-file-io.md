# 47: Streamed and ranged file reads and writes

**What to build:** File bytes move through the API without whole-file copies in memory, and reads fetch only the bytes asked for. One design change in the storage module (streaming writes with hashing, metadata-first authorisation, ranged reads) closes four findings of the [2026-11-16 audit](../../../docs/audits/2026-11-16-ponytail-audit.md). Do it before ticket 22: simulation outputs are saved through these paths and can be large.

**Blocked by:** 46 Phase 3 hardening (same files; keep the diffs separate)

**Status:** done

- [x] A 50 MB upload does not hold several full copies in memory: the body is streamed to its placement while hashed, and the stored object is verified without loading it fully (ADR-003 still holds: verified before the metadata commits). Measure peak memory before and after and record it. See [audit #2](../../../docs/audits/2026-11-16-ponytail-audit.md#2-large-uploads-hold-several-copies-of-the-file-in-memory).
- [x] `read_file` fetches only the requested byte range for packed and standalone versions; integrity is still verified at least once per version per run (AR-8.10, AR-8.16 — say in the ticket how). See [audit #6](../../../docs/audits/2026-11-16-ponytail-audit.md#6-the-agent-re-downloads-the-whole-file-for-every-64-kb-it-reads).
- [x] Issuing a preview token or download link authorises from metadata and reads at most the image signature bytes. See [audit #7](../../../docs/audits/2026-11-16-ponytail-audit.md#7-making-a-preview-link-or-download-link-reads-the-whole-file).
- [x] `Range` on version content either works (206, correct headers, still an attachment) or is removed from the contract; decide with the Product Owner if unclear. See [audit #8](../../../docs/audits/2026-11-16-ponytail-audit.md#8-the-contract-promises-range-downloads-and-the-api-ignores-them).
- [x] AC-06, AC-07 and AC-08 evidence still passes (fault injection at every step, the SIGKILL tests, the API suite on S3); record evidence and update the audit's Status and the handoff.

## Comments

### 2026-11-19: implementation and evidence

Orchestrated: a Claude worker implemented it, a testing agent ran the suites, Codex `gpt-6.2-astra` reviewed it twice (read-only), and the orchestrator reviewed it and committed. Three review rounds in all.

- **#2 streamed uploads:** the upload and save routes keep the body as a stream. Multipart is read by an in-house streaming reader (`apps/api/src/files/multipart.ts`) because adding `@fastify/busboy` was refused. `Storage.prepare` copies bytes up to the 288 KiB threshold into one owned buffer and stages them; past it, the bytes stream to a standalone object (S3 multipart in 8 MiB parts, or a temp file plus rename) while they are hashed, then are verified by a streamed read before the version transaction (ADR-003). Copy and restore stream from `Storage.stream`, which fails at the end on a mismatch. Migration 0012 lets `storage_objects.size`/`sha256` be NULL while `uploading` and requires them once `verified`. The 50 MiB cap applies while streaming, and a declared `Content-Length` over the cap gets 413 before the body is read.
- **Peak memory, one 50 MiB multipart upload** (`measure-upload.mts`, curl client in a separate process, RSS increase over a warm baseline):

  | Store | Before | After |
  |---|---|---|
  | Filesystem | +287 MiB | +30.1 MiB (final code) |
  | S3 (SeaweedFS 3.97) | +300 MiB | +52.3 MiB (final code; +50 to +63 across earlier runs) |

  An octet-stream PUT went from +87 to +33 MiB (filesystem) and from +158 to +46 MiB (S3). What remains is streamed chunks waiting for garbage collection, less than one copy of the file.
- **#6 `read_file` integrity (AR-8.10, AR-8.16):** the first `read_file` of a version in a run verifies the whole version's length and SHA-256 with a streamed hash (`Storage.verify`; staged bytes are hashed inside PostgreSQL). The run's file tools share a `verifiedVersions` set, created once per run in `agent-worker/resolve.ts`, so later reads of that version fetch only their range (a staged `substring`, or a ranged GET inside the pack entry or standalone object). A new run verifies again. Binary files are verified, but their bytes aren't returned. Test: `streamed-file-io.test.ts` "ranged read_file": three 64 KiB pages make one streamed verification plus three 64 KiB ranged GETs; a damaged version is caught on its first read in a run.
- **#7 token issuance:** `ContentTokens.issue` authorises with `Files.version` (metadata only). A PNG/JPEG preview reads only its signature bytes (`signatureLength`). Download links, HTML previews and refused previews read 0 bytes, and non-members get 404 with nothing read.
- **#8 Range:** implemented, not removed (contract 0.4.11). It applies only to `downloadVersionContent`: a single range gets 206 with `Content-Range`, still an attachment with the same safety headers. A range past the end gets 416 `range_not_satisfiable` with `bytes */size`. Multiple ranges, `If-Range` or an unreadable value get 200 with the whole version. The mock has the same behaviour. HEAD on both content routes answers from metadata, with no storage read.
- **Review fixes** (Codex plus the orchestrator), each with a test in `streamed-file-io.test.ts`:
  - **Round 1:**
    - a false closing delimiter `--b--junk` is now 422, so a file is never truncated;
    - one 64 KiB budget for all non-file multipart bytes, and the epilogue is never read;
    - S3 `putStream` copies into one part buffer;
    - a save must be `application/octet-stream` (415 otherwise);
    - `prepare` closes a source it didn't finish;
    - Range applies to GET only;
    - Content-Disposition/Content-Type parameters are parsed left to right.
  - **Round 2:**
    - owned prefix buffer (no views of a source's chunks);
    - 413 instead of a connection reset (a `Content-Length` check, and a request-body wrapper without `return()`);
    - `Content-Transfer-Encoding` other than binary/8bit/7bit is 422;
    - HEAD from metadata.
- **Dismissed or known limits:**
  - **Every 206 re-verifies the whole version.** Kept, for AR-8.10. Previews of large PDFs use the content origin, not this route; a per-process verified cache can come later if range traffic matters.
  - **A standalone upload that outlasts the orphan grace period** (1 h) can be marked orphaned. It fails safe: the commit refuses, and the client gets an error.
  - **Multipart limits at the exact 16 KiB header and padding edges** depend on chunk boundaries.
  - **The delimiter markers** aren't charged to the non-file budget.
  - **`prepare` doesn't call `return()`** after a source's `next()` rejects.
  - **A chunked body refused mid-stream** can still look like a reset to a client that keeps sending.
  - **Incomplete S3 multipart uploads** after a crash are invisible to orphan GC. The README recommends a bucket lifecycle rule (AbortIncompleteMultipartUpload).
- **Verification (testing agent, final code):** typecheck and lint clean; `npm test` api 223 passed + 2 opt-in skips (mock 45, others 11 and 37); API suite on S3 (SeaweedFS 3.97) 223 + 2, run buckets confirmed (AC-08; covers fault injection at every pack and standalone step, AC-06); `compose-storage-sigkill.sh` PASS: 31 versions packed once, 9 below the minimum still staged, orphan collected, all 40 verified (AC-07); mock E2E 114/114; real E2E 47/47 (own database and Redis db 8). Web build not re-run (no web changes). Logs: orchestrator scratchpad `r2-*.log`.
