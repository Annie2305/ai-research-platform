-- Immutable preset data shares the builtin version table and its status-only trigger.
ALTER TABLE tool_definitions ADD COLUMN base_tool_id text;
ALTER TABLE tool_definitions ADD COLUMN base_tool_version text;
ALTER TABLE tool_definitions ADD COLUMN fixed_arguments jsonb;
ALTER TABLE tool_definitions ADD FOREIGN KEY (base_tool_id, base_tool_version)
  REFERENCES tool_definitions(tool_id, version);
ALTER TABLE tool_definitions ADD CONSTRAINT preset_definition CHECK (
  (kind = 'preset' AND base_tool_id IS NOT NULL AND base_tool_version IS NOT NULL
    AND fixed_arguments IS NOT NULL AND jsonb_typeof(fixed_arguments) = 'object')
  OR (kind <> 'preset' AND base_tool_id IS NULL AND base_tool_version IS NULL AND fixed_arguments IS NULL)
);
