CREATE TABLE domain_bundles (
  bundle_id text NOT NULL REFERENCES library_items(item_id),
  version text NOT NULL CHECK (version ~ '^\d+\.\d+\.\d+$'),
  owner_workbench_id uuid REFERENCES workbenches(id),
  domain text NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object' AND NOT manifest ? 'model'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('approved','withdrawn')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(bundle_id,version)
);
CREATE TRIGGER bundles_status_only BEFORE UPDATE OR DELETE ON domain_bundles
  FOR EACH ROW EXECUTE FUNCTION library_rows_status_only();
CREATE TRIGGER bundles_library_identity BEFORE INSERT ON domain_bundles
  FOR EACH ROW EXECUTE FUNCTION ensure_library_identity('bundle','bundle_id');
