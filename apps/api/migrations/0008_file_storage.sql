-- Ticket 15: logical files and immutable, transactionally staged versions.
CREATE TABLE folders (
  id uuid PRIMARY KEY,
  workbench_id uuid NOT NULL REFERENCES workbenches(id),
  parent_id uuid,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by uuid REFERENCES users(id),
  UNIQUE(id, workbench_id),
  FOREIGN KEY(parent_id, workbench_id) REFERENCES folders(id, workbench_id),
  CHECK ((parent_id IS NULL AND name='') OR (parent_id IS NOT NULL AND char_length(name) BETWEEN 1 AND 255 AND name NOT IN ('.','..') AND name !~ '[/\\]'))
);
CREATE UNIQUE INDEX folders_root ON folders(workbench_id) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX folders_live_name ON folders(parent_id, name) WHERE deleted_at IS NULL;

CREATE TABLE files (
  id uuid PRIMARY KEY,
  workbench_id uuid NOT NULL REFERENCES workbenches(id),
  folder_id uuid NOT NULL,
  name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 255 AND name NOT IN ('.','..') AND name !~ '[/\\]'),
  latest_version integer NOT NULL DEFAULT 0 CHECK(latest_version >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by uuid REFERENCES users(id),
  UNIQUE(id, workbench_id),
  FOREIGN KEY(folder_id, workbench_id) REFERENCES folders(id, workbench_id)
);
CREATE UNIQUE INDEX files_live_name ON files(folder_id, name) WHERE deleted_at IS NULL;

CREATE TABLE file_versions (
  id uuid PRIMARY KEY,
  file_id uuid NOT NULL,
  workbench_id uuid NOT NULL REFERENCES workbenches(id),
  version integer NOT NULL CHECK(version > 0),
  size integer NOT NULL CHECK(size >= 0),
  media_type text NOT NULL,
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  storage_state text NOT NULL DEFAULT 'staged' CHECK(storage_state IN ('staged','packed','standalone')),
  created_by_user uuid NOT NULL REFERENCES users(id),
  created_by_kind text NOT NULL CHECK(created_by_kind IN ('user','agent_run','restore','copy')),
  created_by_ref uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(file_id, version),
  UNIQUE(id, workbench_id),
  FOREIGN KEY(file_id, workbench_id) REFERENCES files(id, workbench_id)
);
CREATE TABLE staged_blobs (
  file_version_id uuid PRIMARY KEY,
  workbench_id uuid NOT NULL,
  bytes bytea NOT NULL,
  size integer NOT NULL CHECK(size = octet_length(bytes)),
  staged_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(file_version_id, workbench_id) REFERENCES file_versions(id, workbench_id)
);

-- Each workbench has exactly one stable root, including workbenches created after this migration.
INSERT INTO folders(id, workbench_id, name) SELECT id, id, '' FROM workbenches;
CREATE FUNCTION create_workbench_root() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO folders(id, workbench_id, name) VALUES(NEW.id, NEW.id, '');
  RETURN NEW;
END $$;
CREATE TRIGGER workbench_root AFTER INSERT ON workbenches FOR EACH ROW EXECUTE FUNCTION create_workbench_root();

-- Paths are derived from stable identities; moving a folder never rewrites version metadata.
CREATE VIEW folder_paths AS
WITH RECURSIVE tree AS (
  SELECT f.*, '/'::text AS path FROM folders f WHERE parent_id IS NULL
  UNION ALL
  SELECT f.*, rtrim(t.path, '/') || '/' || f.name FROM folders f JOIN tree t ON f.parent_id=t.id
) SELECT * FROM tree;
