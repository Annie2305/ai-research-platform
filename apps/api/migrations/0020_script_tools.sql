-- Ticket 36: script tools (ADR-023, AR-4.7, agent-tools.md › script tools). A `script` tool definition is Python code
-- plus an input schema; a call runs that code as a `python_execution` job through the run_python path.
-- code_text / code_sha256: the definition's code (UTF-8, at most 64 KiB) and its SHA-256; the execution's
--   `sandbox_executions.code_text` is copied from here, so `code_sha256` on the execution equals the version's.
-- script_timeout_s: the definition's optional `timeout_s` (the job's wall-clock limit; else the snapshot's, else the
--   platform default).
ALTER TABLE tool_definitions ADD COLUMN code_text text;
ALTER TABLE tool_definitions ADD COLUMN code_sha256 text CHECK (code_sha256 ~ '^[0-9a-f]{64}$');
ALTER TABLE tool_definitions ADD COLUMN script_timeout_s integer CHECK (script_timeout_s > 0);
ALTER TABLE tool_definitions ADD CONSTRAINT script_definition CHECK (
  (kind = 'script' AND code_text IS NOT NULL AND code_sha256 IS NOT NULL)
  OR (kind <> 'script' AND code_text IS NULL AND code_sha256 IS NULL AND script_timeout_s IS NULL)
);

-- The validated arguments of a script tool call, staged read-only at /input/.platform/args.json (NULL for run_python,
-- which stages no arguments file).
ALTER TABLE sandbox_executions ADD COLUMN args jsonb CHECK (args IS NULL OR jsonb_typeof(args) = 'object');
