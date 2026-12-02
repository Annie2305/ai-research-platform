# Repo audit, 2026-11-16 (ponytail-audit)

| | |
|---|---|
| **Date** | 2026-11-16 |
| **Commit** | `420f2f7` (branch `feat/phase-3-storage`, after the Phase 3 exit) |
| **Scope** | Whole repo, deepest in the Phase 3 code: `apps/api` storage, content tokens, lineage, files, chat admission, job-worker; the web proxy config and PDF viewer |
| **Checks run** | Phase 3 exit check at this commit (typecheck, lint, `npm test`, API suite on S3, mock and real E2E, Compose SIGKILL, web build, `npm audit --omit=dev`): all passed. Finding 3 was confirmed with `EXPLAIN`. The Compose bucket job was run twice to confirm it is safe to re-run. No code was changed. |
| **Status** | Open (2026-11-16). Ticketed the same day: tickets 46, 47, 48 and an item on ticket 25. See [Routing](#routing). **Fixed:** #1, #5, #9, #11, #12, #14, #15 (ticket 46, 2026-11-16); #2, #6, #7, #8 (ticket 47, 2026-11-19); #3, #4 (ticket 48, 2026-11-19); #10 (ticket 25, 2026-12-02). **Open:** #13 (no ticket). |
| **Previous audit** | [2026-11-14](../archive/2026-11-14-ponytail-audit.md): closed, all 13 findings fixed. |

**What this repo does:** A research workbench platform. Researchers chat with an AI agent, manage files (upload, edit, version, preview), and trace how each file was made. A Next.js web app talks to a Fastify API with PostgreSQL, Redis and S3; an agent-worker runs the AI and a job-worker packs small files into S3.

**Load assumed:** A company research team. Tens to hundreds of users, hundreds of workbenches, files up to 50 MB, several API copies running in Kubernetes.

## Must fix

### 1. Preview and download tokens are written to the logs
`apps/api/src/app.ts` (the `/api/v1/downloads/:token` route and `buildContentApp`), `apps/api/src/main.ts`

- **What this is:** A token is a secret string in a URL (`/p/<token>`, `/api/v1/downloads/<token>`) that lets anyone holding it read a file.
- **Problem:** Both servers log every request URL at the default `info` level, and nothing hides the token. Anyone who can read logs can open a preview for 5 minutes. security-boundaries §7 says tokens are logged only as hashes.
- **Fix:** Add a request serializer (a small function that shapes what gets logged) to both Fastify apps. It replaces the last path part of `/p/…` and `/downloads/…` with its SHA-256. About 10 lines.
- **If we skip it:** File contents leak to anyone with log access, and this fails the Phase 6 security review.

### 2. Large uploads hold several copies of the file in memory
`apps/api/src/files/routes.ts` (multipart and octet-stream parsers), `apps/api/src/storage/storage.ts` (`prepare`, read-back)

- **What this is:** The upload route reads the whole request, parses it as a form, copies the file out, uploads it to S3, then downloads it again to check it.
- **Problem:** A 50 MB upload needs roughly 150–200 MB of memory. Three or four people uploading large files at once can push a 512 MB container over its limit, and it gets killed.
- **Fix:** Check the stored object by size and checksum from a streamed read instead of loading it fully. Stream the upload body to S3 while hashing it.
- **If we skip it:** The API restarts under normal large-file use, and every in-flight request fails.

## Should fix

### 3. Every file query rebuilds the folder tree of the whole database
`apps/api/migrations/0008_file_storage.sql` (`folder_paths`), `apps/api/src/files/files.ts` (`FILE_SELECT`)

- **What this is:** `folder_paths` is a view that computes each folder's full path. Every file lookup, listing, search, attachment and lineage node joins it.
- **Problem:** PostgreSQL cannot filter inside this kind of recursive view. It walks every folder of every workbench first, then keeps one row (confirmed with `EXPLAIN`: a recursive union over all roots, then a filter). Cost grows with the whole company's folder count.
- **Fix:** Compute the path upward from the one folder needed, with a recursive query that starts at that folder's ID. For listings, start at the listed folder.
- **If we skip it:** All file operations get slower for everyone as any workbench adds folders.

### 4. Every small write adds up all staged bytes under one global lock
`apps/api/src/storage/storage.ts` (`commit`, staged branch)

- **What this is:** Before saving a small file, the code sums the size of all files waiting to be packed, to enforce the staging limit. One lock makes all writers wait in line.
- **Problem:** The sum reads every staged row, and the lock is held until the write commits. Small workbenches never reach the pack size (F-05/F-51), so the staged table only grows. Writes then slow down for all workbenches together.
- **Fix:** Keep running totals in a small counter table (one row per workbench plus a global row), updated in the same transaction. Read two rows instead of summing the table.
- **If we skip it:** Save and upload latency rises with the backlog, across the whole platform.

### 5. The job-worker opens a new database connection per workbench every 10 seconds
`apps/api/src/storage/storage.ts` (`workbenchesWithBacklog`, `runPackJobNow`), `apps/api/src/job-worker/cycle.ts`

- **What this is:** Each pass tries to pack every workbench that has any staged file. Each try opens a connection for a lock and then destroys it.
- **Problem:** With 1,000 small workbenches that can never reach 288 KB, that is 1,000 connects every 10 seconds, forever, to pack nothing.
- **Fix:** In `workbenchesWithBacklog`, add `HAVING sum(size) >= target` so only workbenches that can fill a pack are tried. One SQL clause.
- **If we skip it:** Constant connection churn on PostgreSQL that grows with the number of workbenches.

### 6. The agent re-downloads the whole file for every 64 KB it reads
`apps/api/src/files/tools.ts` (`read_file`)

- **What this is:** `read_file` gives the AI at most 64 KB per call and an offset to continue from.
- **Problem:** Each call fetches and checksums the full file, up to 50 MB, and lists all versions. Reading a 50 MB file in pages downloads it about 800 times.
- **Fix:** For packed and standalone files, fetch only the asked byte range. Verify the full checksum only on the first read of a version in a run.
- **If we skip it:** One agent run on a big file makes large S3 traffic and slows other requests.

### 7. Making a preview link or download link reads the whole file
`apps/api/src/files/content.ts` (`issue`)

- **What this is:** Before issuing a token, the code calls the full read path only to check access and the image type.
- **Problem:** A 50 MB file is fetched from S3 and hashed to mint a link, then fetched again when the link is used.
- **Fix:** Check access with the metadata query only. For PNG and JPEG, read just the first 8 bytes.
- **If we skip it:** Opening files in the viewer costs double the S3 reads and memory.

### 8. The contract promises `Range` downloads, and the API ignores them
`docs/api/platform-api.openapi.yaml` (`downloadVersionContent`), `packages/shared-types/src/file-serving.ts`

- **What this is:** `Range` lets a client ask for part of a file. The contract says version downloads support it.
- **Problem:** The server always answers 200 with the full file. A client that asks for bytes 0–99 gets 50 MB.
- **Fix:** Either remove "Supports Range" from the contract, or pass the range down to the ranged S3 read that packed files already use.
- **If we skip it:** Anything built on the contract (resumable downloads, large PDFs) breaks in a confusing way.

### 9. The lineage API is not reachable from the web app
`apps/web/next.config.ts` (`REAL_API_ROUTES`)

- **What this is:** The web app forwards a fixed list of routes to the real API. All others go to the mock.
- **Problem:** `/api/v1/lineage/...` is not in the list, and the mock has no such route. A browser call returns 404 even though the real API works.
- **Fix:** Add the two lineage routes to `REAL_API_ROUTES`. Two lines.
- **If we skip it:** The first UI ticket that shows lineage hits a 404 that looks like a backend bug.

### 10. A lineage request can run up to about 1,000 small queries
`apps/api/src/lineage/lineage.ts` (`graph`)

- **What this is:** The graph is built node by node: one query per node for its details, one per node for its edges.
- **Problem:** A run that read 400 files produces a 500-node graph and around 1,000 database round trips for one page load.
- **Fix:** Load each level in bulk: one edge query with `source_id = ANY(...)`, and one detail query per entity type.
- **If we skip it:** Lineage views are slow for exactly the big runs people most want to trace.

### 11. Safety switches in the storage config have no test
`apps/api/src/storage/config.ts` (`loadObjectStore`), `apps/api/src/job-worker/main.ts` (`faultFromEnv`)

- **What this is:** Two guards: the disk-based file store is refused outside local/CI, and the crash-injection hook `STORAGE_TEST_FAULT` is refused outside local/CI.
- **Problem:** No test fails if someone removes or inverts either check. Production could then store files on a pod's temporary disk, or hang on purpose.
- **Fix:** Move `faultFromEnv` next to the config loader. Add one test file calling both with `DEPLOYMENT_ENV=production`, expecting a config error.
- **If we skip it:** A small refactor can silently turn off a production safety guard.

### 12. File search has no limit
`apps/api/src/files/files.ts` (`search`)

- **What this is:** Search matches a text against every file path in the workbench and returns all hits.
- **Problem:** A one-letter query in a workbench with 50,000 files returns 50,000 rows. The agent tool then keeps only 20.
- **Fix:** Add `LIMIT 200` to the query and pass the tool's limit through.
- **If we skip it:** Typing in the search box, or one agent search, loads the whole file list each time.

## Nice to have

### 13. The same test helpers are copied into seven test files
`apps/api/test/{files,storage,content,lineage,agent-file-access,bundles,library-config}.test.ts`

- **What this is:** Each file defines its own `workbench()` and `upload()` helpers that do the same thing.
- **Problem:** A change to how a workbench or upload is made must be repeated in each copy.
- **Fix:** Keep one copy in `test/helpers.ts` and import it.
- **If we skip it:** Slower test maintenance, nothing breaks.

### 14. Small duplicated or unused code in the content server
`apps/api/src/files/content.ts` (PNG/JPEG signatures), `apps/api/src/app.ts` (`buildContentApp` error handler)

- **What this is:** The PNG/JPEG signature check exists here and in `file-serving.ts`. The content server also has an error handler that its only route never uses, because that route catches errors itself.
- **Problem:** Two places to update for a new image type, and about 6 lines that never run.
- **Fix:** Export one `hasImageSignature` from `file-serving.ts` and use it in both. Delete the unused handler.
- **If we skip it:** Minor confusion only.

### 15. A damaged staged file is logged again every 10 seconds, forever
`apps/api/src/storage/storage.ts` (`pack`)

- **What this is:** If a waiting file fails its checksum, the packer skips it and logs a line.
- **Problem:** It is picked again on every pass, so the same line repeats about 8,600 times a day and nobody is alerted.
- **Fix:** Count such files in the `storage metrics` line and raise one alert there.
- **If we skip it:** Noisy logs, and real data damage is easy to miss.

---

**Verdict:** The design is sound and well tested. Fix 1 (tokens in logs) first, then 2 (upload memory), then 3–5 before real multi-team use.

**Lean:** about -70 lines possible (13 and 14), -0 dependencies.

**Not checked:**
- Chat streaming (SSE), agent run lease and cancel paths, and the Library and agent-config code. The 2026-11-14 audit and tickets 14 and 42 covered these; they were not re-read.
- Most React components beyond the PDF viewer and the proxy config.
- No load test was run. The memory and scale findings come from reading the code plus one `EXPLAIN`.
- The store was only exercised against SeaweedFS, never real company S3.

## Routing

Decided on 2026-11-16 with the Product Owner. Find code by name, because line numbers drift. Tickets link to this report rather than copying the findings.

| Order | Findings | Ticket | When and why |
|---|---|---|---|
| 1 | #1, #5, #9, #11, #12, #14, #15 | [46 Phase 3 hardening](../../.scratch/mvp/issues/46-phase-3-hardening.md) | Now, before Phase 4. Each is a few lines with no schema change; #1 is a written security rule. |
| 2 | #2, #6, #7, #8 | [47 Streamed and ranged file reads and writes](../../.scratch/mvp/issues/47-streamed-ranged-file-io.md) | Before ticket 22: simulation outputs are saved through these paths and can be large. One design change fixes all four. |
| 3 | #3, #4 | [48 File query scale](../../.scratch/mvp/issues/48-file-query-scale.md) | Before the MVP exit (29) and deployment readiness (44). Needs a migration. #4's urgency depends on F-05/F-51. |
| 4 | #10 | [25 Grants, revocation, lineage redaction](../../.scratch/mvp/issues/25-grants-redaction-isolation.md) | Ticket 25 reworks lineage visibility anyway. |
| — | #13 | No ticket | Merge the test helpers whenever a ticket next touches those test files. |
