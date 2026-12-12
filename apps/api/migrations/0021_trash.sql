-- HC-06: Trash (Product Owner, 2026-12-12). Deleting a file or folder moves it to the workbench's Trash; it can be
-- restored until its `purge_after` and is then purged permanently by the job-worker: the logical identity, every
-- version and their stored bytes.
--
-- trash_root: for a deleted file or folder, the ID of the item whose deletion removed it: its own ID for the item a
-- user deleted (a Trash entry), the deleted folder's ID for everything deleted with that folder. Restoring an entry acts
-- on exactly the rows with its `trash_root`; an item deleted earlier inside that folder stays its own entry.
-- trashed_at: when the item entered the Trash, on the database's clock (`clock_timestamp()` read after the workbench
-- lock is held, so a delete that waited for the lock loses none of the period). `deleted_at` keeps its old meaning.
-- purge_after: `trashed_at` + TRASH_RETENTION_DAYS, fixed at delete time: a later configuration change never moves an
-- existing deadline, and the API (listing, restore) and the job-worker (purge) all read this one value.
-- purge_retry_at: the purge postponed this entry (a job pins one of its versions, an entry inside a folder isn't due
-- yet, or the purge failed); it is not tried again before this time, so it never holds up other entries.
-- All but purge_retry_at are NULL exactly when the item is live.
ALTER TABLE folders ADD COLUMN trash_root uuid, ADD COLUMN trashed_at timestamptz, ADD COLUMN purge_after timestamptz, ADD COLUMN purge_retry_at timestamptz;
ALTER TABLE files ADD COLUMN trash_root uuid, ADD COLUMN trashed_at timestamptz, ADD COLUMN purge_after timestamptz, ADD COLUMN purge_retry_at timestamptz;

-- Items deleted before this migration (orchestrator decision, HC-06 review round 1). Equal `deleted_at` values can't
-- prove what was deleted together (an earlier folder delete rewrote `deleted_at` on everything below it, including what
-- was already deleted), so each deleted row becomes its own entry: restoring a folder brings back only that folder,
-- and what was inside it restores separately, into it if it is live again, else to the root. Nothing deleted earlier
-- comes back with it, and an entry never collides with itself. Each gets the policy's 30 days from the upgrade.
-- `clock_timestamp()` (read once per statement), not `now()`: the transaction may have waited for the locks above.
UPDATE folders SET trash_root = id, trashed_at = c.t, purge_after = c.t + make_interval(hours => 24 * 30)
  FROM (SELECT clock_timestamp() AS t) c WHERE deleted_at IS NOT NULL;
UPDATE files SET trash_root = id, trashed_at = c.t, purge_after = c.t + make_interval(hours => 24 * 30)
  FROM (SELECT clock_timestamp() AS t) c WHERE deleted_at IS NOT NULL;
-- Deleting now revokes the item's grants; a grant on an item deleted before this migration is revoked now, by whoever
-- deleted it (or the workbench's creator when that isn't recorded).
UPDATE resource_grants g SET revoked_at = now(), revoked_by = x.by
  FROM (SELECT 'file' AS t, f.id, COALESCE(f.deleted_by, w.created_by) AS by FROM files f JOIN workbenches w ON w.id = f.workbench_id WHERE f.deleted_at IS NOT NULL
        UNION ALL
        SELECT 'folder', d.id, COALESCE(d.deleted_by, w.created_by) FROM folders d JOIN workbenches w ON w.id = d.workbench_id WHERE d.deleted_at IS NOT NULL) x
 WHERE g.revoked_at IS NULL AND g.resource_type = x.t AND g.resource_id = x.id;

ALTER TABLE folders ADD CONSTRAINT folders_trash CHECK ((deleted_at IS NULL) = (trash_root IS NULL) AND (deleted_at IS NULL) = (trashed_at IS NULL) AND (deleted_at IS NULL) = (purge_after IS NULL));
ALTER TABLE files ADD CONSTRAINT files_trash CHECK ((deleted_at IS NULL) = (trash_root IS NULL) AND (deleted_at IS NULL) = (trashed_at IS NULL) AND (deleted_at IS NULL) = (purge_after IS NULL));

-- A workbench's Trash entries, newest first (listTrash), and every due entry (the purge).
CREATE INDEX folders_trash_entries ON folders(workbench_id, deleted_at DESC, id DESC) WHERE trash_root = id;
CREATE INDEX files_trash_entries ON files(workbench_id, deleted_at DESC, id DESC) WHERE trash_root = id;
CREATE INDEX folders_trash_due ON folders(purge_after) WHERE trash_root = id;
CREATE INDEX files_trash_due ON files(purge_after) WHERE trash_root = id;
-- The rows of one entry (restore, purge).
CREATE INDEX folders_trash_root ON folders(trash_root) WHERE trash_root IS NOT NULL;
CREATE INDEX files_trash_root ON files(trash_root) WHERE trash_root IS NOT NULL;

-- A purged version leaves the records that pinned it: a simulation's or Python execution's input keeps its name (and
-- the run its record) with no version, shown like an input the viewer can't read (name only). A purged log or output
-- folder is forgotten the same way. The purge never removes a version a queued or running job still pins.
ALTER TABLE simulation_run_inputs ALTER COLUMN file_version_id DROP NOT NULL;
ALTER TABLE simulation_run_inputs DROP CONSTRAINT simulation_run_inputs_file_version_id_fkey;
ALTER TABLE simulation_run_inputs ADD CONSTRAINT simulation_run_inputs_file_version_id_fkey
  FOREIGN KEY (file_version_id) REFERENCES file_versions(id) ON DELETE SET NULL;
ALTER TABLE sandbox_execution_inputs ALTER COLUMN file_version_id DROP NOT NULL;
ALTER TABLE sandbox_execution_inputs DROP CONSTRAINT sandbox_execution_inputs_file_version_id_fkey;
ALTER TABLE sandbox_execution_inputs ADD CONSTRAINT sandbox_execution_inputs_file_version_id_fkey
  FOREIGN KEY (file_version_id) REFERENCES file_versions(id) ON DELETE SET NULL;
ALTER TABLE sandbox_executions DROP CONSTRAINT sandbox_executions_log_file_version_id_fkey;
ALTER TABLE sandbox_executions ADD CONSTRAINT sandbox_executions_log_file_version_id_fkey
  FOREIGN KEY (log_file_version_id) REFERENCES file_versions(id) ON DELETE SET NULL;
ALTER TABLE sandbox_executions DROP CONSTRAINT sandbox_executions_output_folder_id_fkey;
ALTER TABLE sandbox_executions ADD CONSTRAINT sandbox_executions_output_folder_id_fkey
  FOREIGN KEY (output_folder_id) REFERENCES folders(id) ON DELETE SET NULL;
-- Preview and download tokens of a purged version go with it.
ALTER TABLE access_tokens DROP CONSTRAINT access_tokens_file_version_id_workbench_id_fkey;
ALTER TABLE access_tokens ADD CONSTRAINT access_tokens_file_version_id_workbench_id_fkey
  FOREIGN KEY (file_version_id, workbench_id) REFERENCES file_versions(id, workbench_id) ON DELETE CASCADE;

-- Bytes of purged versions still inside a verified pack: the job-worker rewrites such a pack without them (compaction)
-- and the old object goes to orphan GC. An emptied pack is orphaned at once.
-- compact_retry_at: compaction couldn't take this pack (its survivors don't fit in staging, or it failed); it is tried
-- again from then on, queued behind packs not yet tried.
ALTER TABLE storage_objects ADD COLUMN dead_bytes bigint NOT NULL DEFAULT 0 CHECK (dead_bytes >= 0), ADD COLUMN compact_retry_at timestamptz;
CREATE INDEX storage_objects_compactable ON storage_objects(workbench_id) WHERE dead_bytes > 0 AND status = 'verified';

-- The purge deletes a version's staged bytes as its transaction's last statement (`Storage.forget`): their delete
-- trigger updates the global `staging_total` row, which must not stay locked while the rest of the purge runs. The
-- foreign key to the version is checked at commit there (SET CONSTRAINTS ... DEFERRED), immediately everywhere else.
ALTER TABLE staged_blobs ALTER CONSTRAINT staged_blobs_file_version_id_workbench_id_fkey DEFERRABLE INITIALLY IMMEDIATE;
