-- ADR-023: stable Library identities and immutable prompt versions. Skills/tools keep their existing tables so
-- schema-1 snapshots and legacy catalogue registration remain valid.
-- Workbench-authored skills use the normative ws_ prefix; existing platform slug IDs remain valid.
ALTER TABLE skills DROP CONSTRAINT skills_skill_id_check;
ALTER TABLE skills ADD CONSTRAINT skills_skill_id_check CHECK (skill_id ~ '^([a-z0-9][a-z0-9-]{0,63}|ws_[a-f0-9]{32})$');

CREATE TABLE library_items (
  item_id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('skill', 'prompt', 'tool', 'bundle')),
  owner_workbench_id uuid REFERENCES workbenches(id),
  forked_from jsonb CHECK (forked_from IS NULL OR jsonb_typeof(forked_from) = 'object'),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX library_items_owner ON library_items(owner_workbench_id);

INSERT INTO library_items(item_id,kind,owner_workbench_id,created_by,created_at)
SELECT DISTINCT ON (skill_id) skill_id,'skill',owner_workbench_id,created_by,created_at
FROM skills ORDER BY skill_id,created_at;
INSERT INTO library_items(item_id,kind,owner_workbench_id,created_by,created_at)
SELECT DISTINCT ON (tool_id) tool_id,'tool',owner_workbench_id,created_by,created_at
FROM tool_definitions ORDER BY tool_id,created_at;

CREATE TABLE prompts (
  prompt_id text NOT NULL,
  version text NOT NULL CHECK (version ~ '^\d+\.\d+\.\d+$'),
  owner_workbench_id uuid REFERENCES workbenches(id),
  name text NOT NULL,
  description text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('system','message')),
  body text NOT NULL,
  variables text[] NOT NULL DEFAULT '{}',
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('approved','withdrawn')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(prompt_id,version)
);
CREATE TRIGGER prompts_status_only BEFORE UPDATE OR DELETE ON prompts
  FOR EACH ROW EXECUTE FUNCTION library_rows_status_only();

-- Ensure old catalogue routes and future tool writers also share identities. Identity ownership never changes.
CREATE FUNCTION ensure_library_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  item text;
  existing library_items%ROWTYPE;
BEGIN
  item := to_jsonb(NEW)->>TG_ARGV[1];
  INSERT INTO library_items(item_id,kind,owner_workbench_id,created_by)
    VALUES(item,TG_ARGV[0],NEW.owner_workbench_id,NEW.created_by) ON CONFLICT DO NOTHING;
  SELECT * INTO existing FROM library_items WHERE item_id = item;
  IF existing.kind <> TG_ARGV[0] OR existing.owner_workbench_id IS DISTINCT FROM NEW.owner_workbench_id THEN
    RAISE EXCEPTION 'Library identity kind and scope are immutable' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER skills_library_identity BEFORE INSERT ON skills
  FOR EACH ROW EXECUTE FUNCTION ensure_library_identity('skill','skill_id');
CREATE TRIGGER tools_library_identity BEFORE INSERT ON tool_definitions
  FOR EACH ROW EXECUTE FUNCTION ensure_library_identity('tool','tool_id');
CREATE TRIGGER prompts_library_identity BEFORE INSERT ON prompts
  FOR EACH ROW EXECUTE FUNCTION ensure_library_identity('prompt','prompt_id');
CREATE TRIGGER library_items_immutable BEFORE UPDATE OR DELETE ON library_items
  FOR EACH ROW EXECUTE FUNCTION agent_config_versions_immutable();
