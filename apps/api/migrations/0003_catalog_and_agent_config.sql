-- 0003: model catalogue, tool definitions, skills and immutable agent configuration snapshots
-- (data-model.md §3, ADR-014, ADR-021; ticket 13). Library scopes, prompts and Domain Bundles come with ADR-023
-- (tickets 30 and 31); `owner_workbench_id` is already here so those tickets only add rows and columns.

-- A pi-ai 1.5.2 `Model` per entry (R-07). Entries are immutable except `status`: a changed model is a new revision.
-- `secret_ref` names a server-side secret (`env:MODEL_SECRET_<NAME>`, or `none` for a keyless endpoint) and is never
-- returned. The prefix stops an entry from sending another worker variable (DATABASE_URL, ...) to a model endpoint.
CREATE TABLE model_catalog_entries (
  id           uuid        PRIMARY KEY,
  provider_id  text        NOT NULL CHECK (provider_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  model_id     text        NOT NULL CHECK (char_length(model_id) BETWEEN 1 AND 200),
  pi_model     jsonb       NOT NULL CHECK (jsonb_typeof(pi_model) = 'object'),
  secret_ref   text        NOT NULL CHECK (secret_ref = 'none' OR secret_ref ~ '^env:MODEL_SECRET_[A-Z0-9_]{1,100}$'),
  status       text        NOT NULL CHECK (status IN ('approved', 'deprecated', 'revoked')),
  revision     integer     NOT NULL CHECK (revision >= 1),
  -- NULL for rows the platform seeds (the backfill below, local and CI development entries).
  created_by   uuid        REFERENCES users (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, model_id, revision)
);

CREATE FUNCTION model_catalog_entries_status_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'model_catalog_entries rows are never deleted; revoke them' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
    RAISE EXCEPTION 'model_catalog_entries: only status may change; register a new revision' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER model_catalog_entries_status_only BEFORE UPDATE OR DELETE ON model_catalog_entries
  FOR EACH ROW EXECUTE FUNCTION model_catalog_entries_status_only();

-- Builtin tools are synced from code on deploy (AR-4.4, `syncBuiltinTools`). Immutable except `status`.
CREATE TABLE tool_definitions (
  tool_id              text        NOT NULL CHECK (tool_id ~ '^[a-z][a-z0-9_]{2,47}$'),
  version              text        NOT NULL CHECK (version ~ '^\d+\.\d+\.\d+$'),
  kind                 text        NOT NULL DEFAULT 'builtin' CHECK (kind IN ('builtin', 'preset', 'script')),
  owner_workbench_id   uuid        REFERENCES workbenches (id),
  name                 text        NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{2,47}$'),
  description          text        NOT NULL,
  input_schema         jsonb       NOT NULL CHECK (jsonb_typeof(input_schema) = 'object'),
  output_schema        jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(output_schema) = 'object'),
  required_permission  text        NOT NULL,
  execution_mode       text        NOT NULL DEFAULT 'sequential' CHECK (execution_mode IN ('sequential', 'parallel')),
  replay               text        NOT NULL CHECK (replay IN ('never', 'safe')),
  timeout_ms           integer     NOT NULL CHECK (timeout_ms > 0),
  status               text        NOT NULL CHECK (status IN ('approved', 'withdrawn')),
  created_by           uuid        REFERENCES users (id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tool_id, version),
  CHECK (kind <> 'builtin' OR owner_workbench_id IS NULL)
);

-- Skills registered from version-controlled bundles (ADR-021): SKILL.md plus text resources, immutable.
CREATE TABLE skills (
  skill_id            text        NOT NULL CHECK (skill_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  version             text        NOT NULL CHECK (version ~ '^\d+\.\d+\.\d+$'),
  owner_workbench_id  uuid        REFERENCES workbenches (id),
  name                text        NOT NULL,
  description         text        NOT NULL,
  body_md             text        NOT NULL,
  text_resources      jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(text_resources) = 'object'),
  -- Agent Skills `allowed-tools`: the tools the skill requires (PR-2.4).
  allowed_tools       text[]      NOT NULL DEFAULT '{}',
  content_sha256      text        NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  rendered_bytes      integer     NOT NULL CHECK (rendered_bytes > 0),
  status              text        NOT NULL CHECK (status IN ('approved', 'withdrawn')),
  visibility          text        NOT NULL DEFAULT 'all' CHECK (visibility IN ('all', 'listed')),
  created_by          uuid        REFERENCES users (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (skill_id, version)
);

CREATE TABLE skill_visibility (
  skill_id      text NOT NULL,
  workbench_id  uuid NOT NULL REFERENCES workbenches (id),
  PRIMARY KEY (skill_id, workbench_id)
);

CREATE FUNCTION library_rows_status_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '% rows are never deleted; withdraw them', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
    RAISE EXCEPTION '%: only status may change; register a new version', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tool_definitions_status_only BEFORE UPDATE OR DELETE ON tool_definitions
  FOR EACH ROW EXECUTE FUNCTION library_rows_status_only();
CREATE TRIGGER skills_status_only BEFORE UPDATE OR DELETE ON skills
  FOR EACH ROW EXECUTE FUNCTION library_rows_status_only();

-- One immutable row per saved configuration (ADR-014). No UPDATE or DELETE, ever.
CREATE TABLE agent_config_versions (
  id               uuid        PRIMARY KEY,
  workbench_id     uuid        NOT NULL REFERENCES workbenches (id),
  version          integer     NOT NULL CHECK (version >= 1),
  snapshot         jsonb       NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  snapshot_sha256  text        NOT NULL CHECK (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  -- NULL only for versions created by the backfill below.
  created_by       uuid        REFERENCES users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workbench_id, version)
);

CREATE FUNCTION agent_config_versions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'agent_config_versions is immutable: save a new version' USING ERRCODE = 'restrict_violation';
END;
$$;
CREATE TRIGGER agent_config_versions_immutable BEFORE UPDATE OR DELETE ON agent_config_versions
  FOR EACH ROW EXECUTE FUNCTION agent_config_versions_immutable();

ALTER TABLE workbenches
  ADD CONSTRAINT workbenches_current_agent_config_fk FOREIGN KEY (current_agent_config_version_id) REFERENCES agent_config_versions (id);

-- Backfill (ticket 10 runs used a fixed development configuration): one revoked legacy catalogue entry and, per
-- workbench with runs, one snapshot that references it. Revoked, so it can never be selected for a new run. The
-- workbench's current pointer stays NULL (no usable configuration); the next save takes version max + 1.
DO $$
DECLARE
  legacy_entry uuid;
  wb record;
  version_id uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM agent_runs WHERE agent_config_version_id IS NULL) THEN
    legacy_entry := gen_random_uuid();
    INSERT INTO model_catalog_entries (id, provider_id, model_id, pi_model, secret_ref, status, revision)
    VALUES (legacy_entry, 'scripted', 'scripted-dev-legacy',
      '{"id":"scripted-dev","name":"Scripted development model (ticket 10 runs)","api":"scripted","provider":"scripted","baseUrl":"","reasoning":false,"input":["text"],"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"contextWindow":200000,"maxTokens":8192}'::jsonb,
      'none', 'revoked', 1);
    FOR wb IN SELECT DISTINCT workbench_id FROM agent_runs WHERE agent_config_version_id IS NULL LOOP
      version_id := gen_random_uuid();
      INSERT INTO agent_config_versions (id, workbench_id, version, snapshot, snapshot_sha256)
      SELECT version_id, wb.workbench_id, 1, s, encode(sha256(convert_to(s::text, 'UTF8')), 'hex')
      FROM (SELECT jsonb_build_object(
        'schema', 'agent-config-snapshot/1',
        'model', jsonb_build_object('catalog_entry_id', legacy_entry, 'provider_id', 'scripted', 'model_id', 'scripted-dev-legacy', 'revision', 1),
        'parameters', '{}'::jsonb,
        'tools', '[{"tool_id":"mock_lookup","version":"1.0.0"}]'::jsonb,
        'skills', '[]'::jsonb,
        'limits', '{}'::jsonb,
        'backfilled', true) AS s) AS snap;
      UPDATE agent_runs SET agent_config_version_id = version_id WHERE workbench_id = wb.workbench_id AND agent_config_version_id IS NULL;
    END LOOP;
  END IF;
END;
$$;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_agent_config_version_fk FOREIGN KEY (agent_config_version_id) REFERENCES agent_config_versions (id),
  ALTER COLUMN agent_config_version_id SET NOT NULL;
