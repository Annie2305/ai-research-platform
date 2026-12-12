# Data Model

| | |
|---|---|
| **Spec** | [v0.4](../specs/ai-research-platform-spec.md), AR-9 |
| **Status** | Phase 0 deliverable. Accepted with spec v0.4 (signed off 2026-11-13). Changes go through an ADR. Columns are normative. Exact SQL types and indexes are finalised in the Phase 2 migration. |
| **Date** | 2026-11-13 |
| **Resolves** | R-02, R-05, R-07, R-12, R-13, R-19 |
| **Related ADRs** | ADR-004, ADR-013, ADR-014, ADR-020, ADR-022, ADR-023 |

PostgreSQL is authoritative for all metadata, lineage, job state, transcripts and staged bytes (AR-2.4). IDs are UUIDv7 [P]: they're stable and their creation order is sortable. All timestamps are `timestamptz`. "WB" means the column references `workbenches.id`.

## 1. Changes to the v0.2 core tables

| v0.2 table | v0.4 status | Authority |
|---|---|---|
| `agent_configs`, `tool_configs`, `skill_configs` | **Replaced** by `agent_config_versions` | Owner decision B, ADR-014 (R-19) |
| `messages` | **Replaced** by a read-model **view** over `session_transcript_entries` | ADR-013 (R-02) |
| All other v0.2 core tables | Kept, with columns extended below | v0.2 §7.1 [C] |

## 2. Identity, workbenches and grants

| Table | Columns | Constraints |
|---|---|---|
| `users` | id, identity_provider_id, display_name, status (`active\|disabled`), is_platform_admin, created_at | UNIQUE(identity_provider_id) |
| `workbenches` | id, name, created_by, **current_agent_config_version_id** (FK, nullable until the first config is saved), settings JSONB, created_at, updated_at, deleted_at | `deleted_at` is set by the owner-only soft delete (migration 0007). Memberships, configuration and lineage stay; access checks hide a deleted workbench. |
| `workbench_members` | workbench_id, user_id, role, added_by, created_at | PK(workbench_id, user_id); CHECK role ∈ (`owner`,`editor`,`viewer`). At least one owner per workbench, enforced in a transaction (PR-1.5 [P]). |
| `resource_grants` | id, owner_workbench_id (WB), resource_type, resource_id, grantee_type (`user\|workbench`), grantee_id, permission, granted_by, created_at, revoked_at, revoked_by | CHECK resource_type ∈ (`file`,`folder`); CHECK permission = `read`; CHECK NOT (grantee_type = `workbench` AND grantee_id = owner_workbench_id) (no grant to the resource's own workbench); partial UNIQUE(resource_type, resource_id, grantee_type, grantee_id) WHERE revoked_at IS NULL; CHECK revoked_at and revoked_by both set or both null. A trigger allows only revocation: DELETE, TRUNCATE and any other UPDATE are refused. Coverage of a folder grant is resolved upward at every check, never stored. Migration 0017 (ticket 25). |

## 3. Catalogue, Library and agent configuration (ADR-014, ADR-023)

| Table | Columns | Constraints |
|---|---|---|
| `model_catalog_entries` | id, provider_id, model_id, **pi_model JSONB** (a complete pi-ai `Model`: id, name, api, provider, baseUrl, input, cost, reasoning, contextWindow, maxTokens, plus optional thinkingLevelMap, promptCache, compat; R-07), secret_ref, status (`approved\|deprecated\|revoked`), revision, created_by, created_at | UNIQUE(provider_id, model_id, revision). `pi_model` is validated against pi-ai 1.5.2's `Model` type on insert. |
| `tool_definitions` | tool_id, version, **kind** (`builtin\|preset\|script`), **owner_workbench_id** (WB, NULL = platform scope), name, description, input_schema JSONB, output_schema JSONB, required_permission, execution_mode, replay (`never\|safe`), timeout_ms, **base_tool_id**, **base_tool_version**, **fixed_arguments** JSONB (preset only), **code_text**, **code_sha256**, **script_timeout_s** (script only; migration 0020, ticket 36), **forked_from** JSONB, created_by, created_at, status (`approved\|withdrawn`) | PK(tool_id, version). Immutable after insert. `builtin` rows are seeded from code on deploy (AR-4.4) and always platform scope. CHECK: preset columns set only for `preset`, script columns only for `script` (`code_text` and `code_sha256` required there). The base of a `preset` must be `builtin`. A `script` row has `required_permission` `file.write` and `replay` `never`. |
| `skills` | skill_id, version, **owner_workbench_id** (WB, NULL = platform scope), name, description, body_md, text_resources JSONB, allowed_tools text[], content_sha256, rendered_bytes, status (`approved\|withdrawn`), visibility (`all\|listed`), created_by, created_at | PK(skill_id, version). Content immutable after insert; status may become withdrawn. `visibility` applies to platform scope only. Fork provenance is stored on the Library identity. |
| `skill_visibility` | skill_id, workbench_id | Present only for `visibility = listed` |
| **`prompts`** | prompt_id, version, owner_workbench_id (WB, NULL = platform scope), kind (`system\|message`), name, description, body, variables text[] (named variables, message only), content_sha256, status (`approved\|withdrawn`), created_by, created_at | PK(prompt_id, version). Content immutable after insert; status may become withdrawn. Fork provenance is stored on the Library identity. |
| **`library_items`** | item_id, kind (`skill\|prompt\|tool\|bundle`), owner_workbench_id (WB, NULL = platform scope), forked_from JSONB (`item_id`, `version`; nullable), created_by, created_at | One immutable identity across all versions. Existing skills/tools are registered as identities; each workbench-scope identity, including a withdrawn one, consumes one D-09 item slot. |
| **`domain_bundles`** | bundle_id, version, owner_workbench_id (WB, NULL = platform scope), domain (for example `underfill`), name, description, **manifest JSONB**, manifest_sha256, status (`approved\|withdrawn`), created_by, created_at | PK(bundle_id, version). Immutable after insert. The manifest is validated on insert: every reference exists, is approved, and is visible to the bundle's scope. A platform-scope bundle references platform-scope items only. Built-in bundles and their items are seeded from `apps/api/domain-bundles` by the job-worker (`created_by` NULL; ticket 34). |
| **`agent_config_versions`** | id, workbench_id (WB), version (int), **snapshot JSONB**, snapshot_sha256, created_by, created_at | UNIQUE(workbench_id, version). Immutable: no UPDATE or DELETE grants for the application role. |

**Snapshot shape** (normative; validated on insert by `agent-runtime.validateConfigSnapshot`):

```json
{
  "schema": "agent-config-snapshot/2",
  "model": { "catalog_entry_id": "…", "provider_id": "anthropic", "model_id": "…", "revision": 3 },
  "parameters": { "thinking_level": "medium", "max_output_tokens": 8192, "workbench_prompt": "…" },
  "tools": [ { "tool_id": "read_file", "version": "1.0.0" }, { "tool_id": "run_python", "version": "1.0.0" } ],
  "skills": [ { "skill_id": "underfill-basics", "version": "1.2.0", "content_sha256": "…" } ],
  "prompts": [ { "prompt_id": "underfill-report-style", "version": "1.0.0", "kind": "system", "content_sha256": "…" } ],
  "bundles": [ { "bundle_id": "underfill", "version": "1.0.0", "customised": false } ],
  "limits": { "python": { "job_timeout_s": 120 } }
}
```

**Rules:**
- An update writes a new version, conditional on the caller's `If-Match` matching the current version, and moves `workbenches.current_agent_config_version_id` in the same transaction.
- **Library scope (ADR-023).** Platform-scope item IDs are slugs. Workbench-scope IDs are server-generated (`ws_…` skills, `wt_…` tools, `wp_…` prompts, `wb_…` bundles). A snapshot or bundle may reference a workbench-scope item only when `owner_workbench_id` equals its own workbench; every Library read goes through the central authorisation module.
- **Tool names.** A tool's `name` is what the model sees. It matches `[a-z][a-z0-9_]{2,47}`, is unique within a snapshot, and never equals a `builtin` name unless the tool is that builtin.
- **`bundles` is provenance.** The server computes `customised` on save. Bundle manifests have the shape `{ skills, tools, prompts, parameters?, limits? }`, with the same reference objects as the snapshot and no `model`.
- **Schema 1 snapshots** stay readable; they have no prompts or bundles. New saves use schema 2. Bundle provenance is computed on save from the pinned manifest; publishing another version never rewrites a saved snapshot.
- **D-09 limits.** Platform-admin defaults: 8 KiB UTF-8 per prompt, 96 KiB complete rendered system text (base + skills/resources + enabled system prompts + workbench text + wrappers), 32 enabled tool definitions and 100 local item identities. New versions reuse an identity slot; forks and withdrawn identities count; platform references and workspace files do not. Snapshot save and first-send/configuration-change validation require fixed system/tool input plus output reserve to fit within 50% of the selected model context; subsequent messages/results retain ADR-019 fail-fast behavior. See [the confirmed decision](../decisions/d-09-library-caps-proposal.md).
- If a catalogue entry, tool, skill or prompt in the current snapshot is later withdrawn, **new runs** fail with `config_invalid` until an owner saves a valid snapshot. Historical snapshots stay readable.

## 4. Sessions, transcripts and runs (ADR-013, ADR-022)

| Table | Columns | Constraints |
|---|---|---|
| `chat_sessions` | id, workbench_id (WB), user_id, title, created_at, archived_at | `archived_at` is set by the soft delete (deleteSession). |
| **`session_transcript_entries`** | id, session_id, **seq** bigint, run_id, turn_index, entry_kind (`system\|user\|assistant\|tool_result\|platform_interruption`; `system` added in ticket 10 for Pi's tool-change system messages, which the API's transcript route leaves out), status (`provisional\|committed\|repaired`), **message JSONB** (one pi-agent-core `AgentMessage`), created_at | UNIQUE(session_id, seq). Append-only; the only update allowed is a status transition `provisional → committed\|repaired`. |
| `messages` (view) | session_id, seq, role, text, run_id, created_at | Projects user entries and committed or repaired assistant text |
| `agent_runs` | id, session_id, workbench_id (WB), user_id, **agent_config_version_id** (NOT NULL FK; nullable without FK until ticket 13 creates `agent_config_versions`), status (`queued\|running\|succeeded\|failed\|cancelled`), failure_code (`worker_lost\|context_exceeded\|config_invalid\|identity_mismatch\|provider_error\|…`), **cancel_requested_at**, lease_until, usage JSONB, last_event_cursor, request_id, created_at, started_at, ended_at | **Partial UNIQUE(session_id) WHERE status IN ('queued','running')**: at most one active run per session (R-05). |
| `tool_executions` | id, agent_run_id, **tool_call_id**, tool_id, tool_version, turn_index, input JSONB (validated; large fields replaced by references), status (`started\|succeeded\|failed\|blocked\|cancelled\|interrupted`), error_code, result_summary JSONB, job_id (nullable), started_at, ended_at | UNIQUE(agent_run_id, tool_call_id) |

## 5. Files and storage (ADR-003, ADR-004)

| Table | Columns | Constraints |
|---|---|---|
| `folders` | id, workbench_id (WB), parent_id, name, is_system, created_at, deleted_at, deleted_by, trash_root, trashed_at, purge_after, purge_retry_at | Partial UNIQUE(workbench_id, parent_id, name) WHERE deleted_at IS NULL; `trash_root`, `trashed_at`, `purge_after` NULL exactly when live (migration 0021) |
| `files` | id, workbench_id (WB), folder_id, name, **latest_version** int, created_at, deleted_at, deleted_by, trash_root, trashed_at, purge_after, purge_retry_at | Partial UNIQUE(folder_id, name) WHERE deleted_at IS NULL; `trash_root`, `trashed_at`, `purge_after` NULL exactly when live (migration 0021) |
| `file_versions` | id, file_id, workbench_id (WB), version, size, media_type, sha256, storage_state (`staged\|packed\|standalone`), created_by_user, created_by_kind (`user\|agent_run\|simulation_run\|sandbox_execution\|restore\|copy`), created_by_ref, idempotency_key, created_at | **UNIQUE(file_id, version)**; UNIQUE(id, workbench_id), the target of composite FKs |
| `staged_blobs` | file_version_id, workbench_id, bytes BYTEA, size, staged_at | PK(file_version_id); FK(file_version_id, workbench_id) → file_versions(id, workbench_id) |
| `storage_objects` | id, **workbench_id (NOT NULL for every object; R-13)**, kind (`pack\|standalone`), object_key, size, sha256 (NULL until a streamed standalone upload has ended; required once `verified`, migration 0012), compression (`none` in the MVP; R-11), status (`uploading\|verified\|orphaned\|deleted`), dead_bytes (bytes of purged versions still in a pack, migration 0021), created_at | UNIQUE(id, workbench_id) |
| `pack_entries` | pack_id, file_version_id, workbench_id, offset, length, sha256 | PK(pack_id, file_version_id); FK(pack_id, workbench_id) → storage_objects(id, workbench_id); FK(file_version_id, workbench_id) → file_versions(id, workbench_id). **These make cross-workbench packs impossible** (ADR-004). |
| `standalone_entries` | file_version_id, object_id, workbench_id | Composite FKs as for `pack_entries` |
| `staging_usage` | workbench_id, bytes | PK(workbench_id). Equals `sum(staged_blobs.size)` for the workbench, kept by `staged_blobs` triggers (migration 0013). No FK to `workbenches` here or on `staging_reservations`: an FK check would wait for a version transaction's workbench lock |
| `staging_reservations` | id, workbench_id, size, created_at | Global staging capacity a small write took before its version transaction; deleted by that transaction, released on failure, or released as stale after the orphan grace period |
| `staging_total` | bytes (one row) | Equals `sum(staged_blobs.size) + sum(staging_reservations.size)`; the global staging limit is checked against it |

**Paths (migration 0013).** A folder's path is derived on read by `folder_path(folder_id)`, walking *up* from that folder (one primary-key lookup per level, no depth cutoff; a cycle fails loudly). A folder move is refused when the moved folder is an ancestor of the destination, checked by ID; there is no stored path and no view over every workbench's tree (audit #3). A listing resolves its folder's path once; search walks only its own workbench's tree.

**Trash (HC-06, migration 0021).** Deleting a file or folder sets `deleted_at`, `deleted_by`, `trash_root` (the item's own ID for the item a user deleted, a Trash entry; the deleted folder's ID for everything live below it that went with it), `trashed_at` (the database's `clock_timestamp()` read after the workbench lock) and `purge_after` (`trashed_at` + `TRASH_RETENTION_DAYS` × 24 h, fixed then; CHECK: all four set exactly when deleted). An entry is listed and restorable while `purge_after` is later than the database's now; restoring clears these columns (and `purge_retry_at`) on every row with that `trash_root` (same IDs and versions), into the original parent or the root when that parent is itself deleted, so a live item never sits in a deleted folder. Rows deleted before 0021 became one entry each, with `trashed_at` = the migration's time and 30 days, and their still-active grants were revoked. After `purge_after` the job-worker deletes the entry's rows, everything below it, their `file_versions` and (through `Storage.forget`) their staged bytes and object entries; standalone objects and emptied packs become `orphaned` for GC, and a pack still holding other versions counts `dead_bytes` until it is rewritten without them (or, if what survives is below the minimum object size, its versions go back to `staged`). `purge_retry_at` postpones an entry the purge couldn't take (a pinning job, an entry inside not yet due, a failure); `storage_objects.compact_retry_at` does the same for a pack compaction couldn't take. The purge deletes staged bytes last (the `staged_blobs` → `file_versions` FK is `DEFERRABLE INITIALLY IMMEDIATE` and deferred only there), so the global staging counter row is held only until its commit. Rows that pinned a purged version keep their record without it: `simulation_run_inputs.file_version_id`, `sandbox_execution_inputs.file_version_id`, `sandbox_executions.log_file_version_id` and `.output_folder_id` become NULL (`ON DELETE SET NULL`), and `access_tokens` go with the version (`ON DELETE CASCADE`). Lineage edges and audit events keep the IDs (insert-only).

**Version allocation (R-12).** A new version is created with `SELECT … FROM files WHERE id = $1 FOR UPDATE`, then `latest_version + 1` is inserted. Two concurrent writers to the same file get N+1 and N+2. `write_file` without a base version never gets a conflict. A UI save with a stale base version gets `version_conflict`.

## 6. Jobs, simulations and Python executions

| Table | Columns | Constraints |
|---|---|---|
| `jobs` | id, workbench_id (WB), type (`agent_run\|simulation\|python_execution\|storage_pack\|storage_gc`), status, idempotency_key (`submitSimulation:<user>:<key>`), idempotency_expires_at, payload JSONB, attempt, max_attempts, progress, timeout_at, lease_until, submitted_attempt (the attempt last sent), lease_owner (the claim holding it), polled_at, next_attempt_at, transient_failures (backoff, AR-6.4), **cancel_requested_at**, cancel_status (`accepted\|rejected`: the executor's answer), failure_code, error JSONB, created_by_user, agent_run_id, tool_execution_id, request_id, created_at, started_at, ended_at | UNIQUE(idempotency_key) where set. Migration 0015 (ticket 22). `simulation` jobs (key `submitSimulation:<user>:<key>`) and `python_execution` jobs (key `run_python:<run>:<tool call>`, ticket 27). For a `python_execution` job, `lease_until`/`lease_owner` stay set from the send to the Sandbox Manager until the job ends (renewed by the holding job-worker); an expired lease on a sent job produces `worker_lost` (ticket 28). |
| `simulation_runs` | id, job_id, workbench_id (WB), tool_execution_id (nullable for direct API runs), initiated_by_user, label, simulator_version, simulator_run_id, parameters JSONB, output_folder, status, error JSONB, created_at, started_at, ended_at | UNIQUE(job_id) |
| `simulator_capabilities` | backend, capabilities JSONB (the simulator's `Capabilities`), refreshed_at | Written by the job-worker; submissions validate against it (ticket 22) |
| `simulation_run_inputs` | simulation_run_id, file_version_id, input_name, sha256 | PK(simulation_run_id, input_name) |
| **`sandbox_executions`** | id, job_id, workbench_id (WB), tool_execution_id, **tool_id**, **tool_version** (`run_python`, or the `script` tool that supplied the code; ADR-023), runtime (`python`), **image_digest**, python_version, package_manifest_sha256, **code_text**, **code_sha256**, limits JSONB (incl. `timeout_s`), output_folder (the logical path), output_folder_id (once committed), status, exit_code, failure_code (`timeout\|oom\|output_quota_exceeded\|cancelled\|sandbox_lost\|worker_lost\|access_revoked\|nonzero_exit\|queue_timeout\|staging_capacity_exceeded\|internal`), stdout_bytes, stderr_bytes, stdout_tail, stderr_tail, log_file_version_id, rejected_outputs JSONB, **args** JSONB (a script tool call's validated arguments, staged at `/input/.platform/args.json`; NULL for `run_python`), events_published_at (output events published; a later pass republishes when null), worker_lost_at (set in the claim that takes over a dead job-worker's sent job), cleanup_pending_at (the manager's DELETE isn't confirmed yet; later passes retry), created_at, started_at, ended_at | Code is stored on this internal record, not as a workbench file (owner decision, 2026-11-13). For a script tool, `code_text` is copied from its version, so `code_sha256` equals the version's. Migrations 0018 (ticket 27), 0019 (ticket 28) and 0020 (ticket 36: `args`). |
| `sandbox_execution_inputs` | sandbox_execution_id, file_version_id, mount_name, sha256 | PK(sandbox_execution_id, mount_name); CHECK mount_name matches `[A-Za-z0-9._-]{1,128}` and isn't `.`, `..` or `.platform` |

## 7. Lineage (ADR-020)

| Table | Columns | Constraints |
|---|---|---|
| `lineage_edges` | id, source_type, source_id, relation, target_type, target_id, workbench_id (the workbench of the *source* entity), created_at | Insert-only. CHECK relation ∈ closed set (below). |

Edge direction is **effect → cause**: the source is the newer entity, the target is what it came from or used.

| Relation | Source → Target |
|---|---|
| `used` | simulation_run or sandbox_execution or agent_run → file_version (inputs; agent-run reads) |
| `generated_by` | file_version → agent_run, simulation_run or sandbox_execution |
| `derived_from` | file_version → file_version (agent writes: every version read earlier in the run; AR-10.3 [P]) |
| `copied_from` / `restored_from` | file_version → file_version |
| `invoked` | tool_execution → simulation_run or sandbox_execution |
| `executed_in` | tool_execution → agent_run |
| `configured_by` | agent_run → agent_config_version |

Library Items aren't lineage nodes. They're reached through the snapshot (`configured_by`) and, for `script` tools, through `sandbox_executions.tool_id` and `tool_version`.

Python code and environment aren't separate nodes. They're attributes of the `sandbox_execution` node (`code_sha256`, `image_digest`, `python_version`, `package_manifest_sha256`), and the code text is returned only to authorised readers.

**Redaction (ADR-020).**
- A lineage node is **visible** if the caller can read the underlying entity, through membership or an active grant. Otherwise it's returned as a **redacted reference**:
  ```json
  { "node": "redacted", "entity_type": "file_version", "ref": "rdx_…" }
  ```
- `ref` is HMAC-SHA256(`LINEAGE_REDACTION_KEY`, viewer_workbench_id ‖ entity_type ‖ entity_id), truncated to 128 bits and base32-encoded. It's stable per viewer workbench and not reversible.
- No ID, name, path, content, checksum, timestamp or owner workbench is exposed for a redacted node.
- Traversal doesn't expand past a redacted node.
- Past the root, a node from another workbench (and a simulation's or Python execution's input list) is visible only through a grant that reaches it from the **viewer workbench** or to the caller; another workbench's grant never stands in. A caller who isn't a member of the root's workbench must name the viewer workbench (`workbench_id`).

## 8. Platform tables

| Table | Columns | Notes |
|---|---|---|
| `idempotency_keys` | key, actor_user_id, endpoint, request_sha256, request_fields JSONB, response_ref JSONB, owner_token, locked_until, expires_at, created_at | PK(actor_user_id, endpoint, key). `endpoint` is the contract operationId. While the first request runs: `owner_token` + `locked_until` (a renewed lease), no result. After success: per-field SHA-256 digests (`request_fields`), `response_ref` `{status, body}` (exact JSON text), `expires_at` = 24 h later. Failures leave no row (ticket 38, migration 0014). |
| `access_tokens` | token_sha256, user_id, file_version_id, workbench_id, purpose (`preview\|download`), expires_at, used_at, created_at | FK(file_version_id, workbench_id) → file_versions(id, workbench_id); `used_at` set only on download tokens (migration 0010). Download: single use. Preview: multi-use within the TTL. Re-authorised on every use. |
| `audit_events` | id, actor_user_id, actor_kind (`user\|agent_run\|system`), action, workbench_id, resource_type, resource_id, outcome (`success\|denied\|failed`), request_id, details JSONB, created_at | Append-only: triggers refuse UPDATE, DELETE and TRUNCATE. No foreign keys. Migration 0016 (ticket 24). |

## 9. Transactions that must be atomic

| Operation | Single transaction covers |
|---|---|
| Small-file write | `file_versions` row, `staged_blobs` row (with its `staging_usage` change), claiming its `staging_reservations` row, `files.latest_version`, lineage edges. The reservation itself is taken in a short transaction *before* (it adds to `staging_total`), so the write transaction never locks anything shared between workbenches. |
| Pack commit | storage state `staged → packed` for every entry, plus `pack_entries`. Deleting staged bytes is a **separate, idempotent cleanup step** (R-11). |
| Turn commit | `tool_result` entries, status update to `committed` for the turn |
| Simulation commit | All output `file_versions` (`created_by_kind = simulation_run`), their `generated_by` edges, and the terminal `simulation_runs` and `jobs` status (`Files.writeMany`, ticket 22) |
| Simulation submission | The `jobs`, `simulation_runs` and `simulation_run_inputs` rows and the `used`/`invoked` edges |
| Python execution commit | All output `file_versions` (with staged bytes, or standalone references uploaded beforehand), the log file version, lineage edges, and the terminal `sandbox_executions` and `jobs` status |
| Config update | New `agent_config_versions` row, moving `workbenches.current_agent_config_version_id` |
