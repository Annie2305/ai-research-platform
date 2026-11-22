-- Ticket 48 (audit #3, #4): file queries and small writes cost what their own workbench needs.

-- Audit #3: the `folder_paths` view built the folder tree of every workbench before filtering (PostgreSQL can't push
-- a filter into a recursive view). A path is now resolved upward from the one folder needed: one primary-key lookup
-- per level. Listings resolve the listed folder once; search walks only its own workbench's tree (in the query).
DROP VIEW folder_paths;
-- No depth cutoff (a cut path would be silently wrong): a walk past 100000 levels can only be a cycle
-- (the move guard in `Files.updateFolder` checks ancestry by ID, so none can form) and fails loudly.
CREATE FUNCTION folder_path(folder uuid) RETURNS text LANGUAGE plpgsql STABLE STRICT AS $$
DECLARE
  cur uuid := folder;
  parent uuid;
  part text;
  parts text[] := '{}';
BEGIN
  FOR depth IN 0..100000 LOOP
    SELECT f.parent_id, f.name INTO parent, part FROM folders f WHERE f.id = cur;
    IF NOT FOUND OR parent IS NULL THEN RETURN '/' || array_to_string(parts, '/'); END IF;
    parts := array_prepend(part, parts);
    cur := parent;
  END LOOP;
  RAISE EXCEPTION 'folder % has more than 100000 ancestors (a cycle?)', folder;
END $$;
-- Search filters a workbench's live files; this keeps it from scanning every workbench's files.
CREATE INDEX files_live_workbench ON files(workbench_id) WHERE deleted_at IS NULL;

-- Audit #4: the staging capacity check summed every staged row under one global lock held until commit. Running
-- totals replace the sums; only `apps/api/src/storage` touches these tables (AP-04).
--
-- `staging_usage`: staged bytes per workbench, exactly `sum(staged_blobs.size)` for it, kept by the triggers below
-- in the same transaction as the rows (so failed writes and crashes roll both back together). A write locks only
-- its own workbench's row.
-- No foreign keys to `workbenches` on the counter tables: an FK check takes KEY SHARE on the workbench row, which a
-- version transaction holds FOR UPDATE, and a reservation must never wait for that while it holds `staging_total`.
CREATE TABLE staging_usage (
  workbench_id uuid PRIMARY KEY,
  bytes bigint NOT NULL DEFAULT 0
);
-- `staging_reservations`: global capacity a small write took before its version transaction (`Storage.prepare`, in
-- its own short transaction), so the version transaction never holds a global lock. The version transaction deletes
-- its reservation as it inserts the staged row; a failed write releases it; a crash leaves it until
-- `releaseStaleReservations` (after the orphan grace period).
CREATE TABLE staging_reservations (
  id uuid PRIMARY KEY,
  workbench_id uuid NOT NULL,
  size integer NOT NULL CHECK (size >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staging_reservations_age ON staging_reservations(created_at);
CREATE INDEX staging_reservations_workbench ON staging_reservations(workbench_id);
-- `staging_total`: one row, exactly `sum(staged_blobs.size) + sum(staging_reservations.size)`. Reserving adds,
-- releasing a reservation and deleting staged rows (trigger) subtract; turning a reservation into a staged row
-- changes neither side. No CHECK (bytes >= 0) on either counter: a drifted counter must not block pack cleanup;
-- `Storage.metrics` reports drift (`staging_counters_mismatch`) and `repairStagingCounters` recomputes.
CREATE TABLE staging_total (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  bytes bigint NOT NULL
);

CREATE FUNCTION staging_usage_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO staging_usage(workbench_id, bytes) SELECT workbench_id, sum(size) FROM new_rows GROUP BY workbench_id
    ON CONFLICT (workbench_id) DO UPDATE SET bytes = staging_usage.bytes + EXCLUDED.bytes;
  -- `staging_total` is unchanged: it already holds these bytes as the writer's reservation.
  RETURN NULL;
END $$;
CREATE FUNCTION staging_usage_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Lock in workbench order, so concurrent cleanups can't deadlock on each other's rows.
  PERFORM 1 FROM staging_usage WHERE workbench_id IN (SELECT workbench_id FROM old_rows) ORDER BY workbench_id FOR UPDATE;
  UPDATE staging_usage u SET bytes = u.bytes - d.bytes
    FROM (SELECT workbench_id, sum(size) AS bytes FROM old_rows GROUP BY workbench_id) d WHERE u.workbench_id = d.workbench_id;
  UPDATE staging_total t SET bytes = t.bytes - d.removed FROM (SELECT sum(size) AS removed FROM old_rows) d WHERE d.removed > 0;
  RETURN NULL;
END $$;
-- Staged bytes are immutable once written; only same-length rewrites (simulated disk damage in tests) may update.
CREATE FUNCTION staged_blobs_keep_size() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.size <> OLD.size OR NEW.workbench_id <> OLD.workbench_id THEN
    RAISE EXCEPTION 'staged_blobs size and workbench are immutable (staging counters depend on them)';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER staging_usage_insert AFTER INSERT ON staged_blobs REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION staging_usage_insert();
CREATE TRIGGER staging_usage_delete AFTER DELETE ON staged_blobs REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION staging_usage_delete();
CREATE TRIGGER staged_blobs_keep_size BEFORE UPDATE ON staged_blobs FOR EACH ROW EXECUTE FUNCTION staged_blobs_keep_size();

-- Start from the rows already staged (migrations run before the API and job-worker start).
LOCK TABLE staged_blobs IN SHARE MODE;
INSERT INTO staging_usage(workbench_id, bytes) SELECT workbench_id, sum(size) FROM staged_blobs GROUP BY workbench_id;
INSERT INTO staging_total(bytes) SELECT COALESCE(sum(size), 0) FROM staged_blobs;
