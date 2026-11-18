-- Ticket 18: lineage edges (AR-10, data-model §7). Direction is effect → cause; edges are insert-only and reference
-- stable entity IDs (file *versions*, never paths or storage keys), so rename, move, delete and packing never touch them.
CREATE TABLE lineage_edges (
  id uuid PRIMARY KEY,
  source_type text NOT NULL CHECK(source_type IN ('file_version','agent_run','tool_execution','simulation_run','sandbox_execution')),
  source_id uuid NOT NULL,
  relation text NOT NULL CHECK(relation IN ('used','generated_by','derived_from','copied_from','restored_from','invoked','executed_in','configured_by')),
  target_type text NOT NULL CHECK(target_type IN ('file_version','agent_run','simulation_run','sandbox_execution','agent_config_version')),
  target_id uuid NOT NULL,
  -- The workbench of the *source* entity (data-model §7).
  workbench_id uuid NOT NULL REFERENCES workbenches(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(source_type, source_id, relation, target_type, target_id),
  -- The closed edge set: which entity types each relation connects.
  CHECK (
    (relation = 'used' AND source_type IN ('agent_run','simulation_run','sandbox_execution') AND target_type = 'file_version') OR
    (relation = 'generated_by' AND source_type = 'file_version' AND target_type IN ('agent_run','simulation_run','sandbox_execution')) OR
    (relation IN ('derived_from','copied_from','restored_from') AND source_type = 'file_version' AND target_type = 'file_version') OR
    (relation = 'invoked' AND source_type = 'tool_execution' AND target_type IN ('simulation_run','sandbox_execution')) OR
    (relation = 'executed_in' AND source_type = 'tool_execution' AND target_type = 'agent_run') OR
    (relation = 'configured_by' AND source_type = 'agent_run' AND target_type = 'agent_config_version')
  )
);
CREATE INDEX lineage_edges_target ON lineage_edges(target_type, target_id);

CREATE FUNCTION lineage_edges_insert_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'lineage_edges is insert-only' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER lineage_edges_insert_only BEFORE UPDATE OR DELETE ON lineage_edges
  FOR EACH ROW EXECUTE FUNCTION lineage_edges_insert_only();

-- Backfill from what earlier tickets already recorded, so history is traceable too.
INSERT INTO lineage_edges(id, source_type, source_id, relation, target_type, target_id, workbench_id, created_at)
SELECT gen_random_uuid(), 'agent_run', r.id, 'configured_by', 'agent_config_version', r.agent_config_version_id, r.workbench_id, r.created_at
FROM agent_runs r WHERE r.agent_config_version_id IS NOT NULL;

INSERT INTO lineage_edges(id, source_type, source_id, relation, target_type, target_id, workbench_id, created_at)
SELECT gen_random_uuid(), 'tool_execution', t.id, 'executed_in', 'agent_run', t.agent_run_id, r.workbench_id, t.started_at
FROM tool_executions t JOIN agent_runs r ON r.id = t.agent_run_id;

INSERT INTO lineage_edges(id, source_type, source_id, relation, target_type, target_id, workbench_id, created_at)
SELECT gen_random_uuid(), 'file_version', v.id, 'generated_by', 'agent_run', v.created_by_ref, v.workbench_id, v.created_at
FROM file_versions v JOIN agent_runs r ON r.id = v.created_by_ref WHERE v.created_by_kind = 'agent_run';

INSERT INTO lineage_edges(id, source_type, source_id, relation, target_type, target_id, workbench_id, created_at)
SELECT gen_random_uuid(), 'file_version', v.id, CASE v.created_by_kind WHEN 'copy' THEN 'copied_from' ELSE 'restored_from' END, 'file_version', v.created_by_ref, v.workbench_id, v.created_at
FROM file_versions v JOIN file_versions s ON s.id = v.created_by_ref WHERE v.created_by_kind IN ('copy','restore');
