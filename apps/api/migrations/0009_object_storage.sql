-- Ticket 16: S3 placement. Small versions stay staged until a per-workbench pack is verified (ADR-003, ADR-004);
-- large versions are verified standalone objects before their metadata commits (AR-8.4).
CREATE TABLE storage_objects (
  id uuid PRIMARY KEY,
  -- Every object, pack or standalone, records its workbench (R-13).
  workbench_id uuid NOT NULL REFERENCES workbenches(id),
  kind text NOT NULL CHECK(kind IN ('pack','standalone')),
  object_key text NOT NULL UNIQUE,
  size bigint NOT NULL CHECK(size >= 0),
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  compression text NOT NULL DEFAULT 'none' CHECK(compression = 'none'), -- R-11: no compression in the MVP
  -- The row is written *before* the upload, so every object the platform puts is known here; an `uploading`
  -- row that never commits is an orphan for detection and GC.
  status text NOT NULL DEFAULT 'uploading' CHECK(status IN ('uploading','verified','orphaned','deleted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id, workbench_id),
  UNIQUE(id, workbench_id, kind)
);
CREATE INDEX storage_objects_open ON storage_objects(status, created_at) WHERE status IN ('uploading','orphaned');

-- The composite foreign keys make a cross-workbench pack impossible (ADR-004): the pack and the version must both
-- belong to the entry's workbench. `kind` pins entries to the right object kind.
CREATE TABLE pack_entries (
  pack_id uuid NOT NULL,
  file_version_id uuid NOT NULL UNIQUE, -- a version is packed at most once
  workbench_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'pack' CHECK(kind = 'pack'),
  byte_offset bigint NOT NULL CHECK(byte_offset >= 0),
  length integer NOT NULL CHECK(length >= 0),
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY(pack_id, file_version_id),
  FOREIGN KEY(pack_id, workbench_id, kind) REFERENCES storage_objects(id, workbench_id, kind),
  FOREIGN KEY(file_version_id, workbench_id) REFERENCES file_versions(id, workbench_id)
);

CREATE TABLE standalone_entries (
  file_version_id uuid PRIMARY KEY,
  object_id uuid NOT NULL UNIQUE,
  workbench_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'standalone' CHECK(kind = 'standalone'),
  FOREIGN KEY(object_id, workbench_id, kind) REFERENCES storage_objects(id, workbench_id, kind),
  FOREIGN KEY(file_version_id, workbench_id) REFERENCES file_versions(id, workbench_id)
);

-- Pack planning and backlog metrics read staged versions oldest first, per workbench.
CREATE INDEX staged_blobs_backlog ON staged_blobs(workbench_id, staged_at);
CREATE INDEX file_versions_staged ON file_versions(workbench_id, created_at) WHERE storage_state = 'staged';
