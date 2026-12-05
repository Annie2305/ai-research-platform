-- Ticket 27: Python executions (ADR-015, PR-8, data-model §6). `run_python` records a `python_execution` job and its
-- `sandbox_executions` row (the code, its SHA-256, the requested limits) and pinned inputs in one transaction; the
-- job-worker runs it through the Sandbox Manager and commits the outputs, the log, their lineage and the terminal
-- status in one transaction (data-model §9 "Python execution commit"). The code is stored here, never as a workbench
-- file (owner decision, 2026-11-13).
CREATE TABLE sandbox_executions (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL UNIQUE REFERENCES jobs(id),
  workbench_id uuid NOT NULL REFERENCES workbenches(id),
  -- The tool call that asked for it (lineage: tool_execution `invoked` sandbox_execution).
  tool_execution_id uuid REFERENCES tool_executions(id),
  -- `run_python`, or the `script` tool that supplied the code (ADR-023).
  tool_id text NOT NULL,
  tool_version text NOT NULL,
  runtime text NOT NULL DEFAULT 'python' CHECK(runtime = 'python'),
  -- Reported by the Sandbox Manager when the sandbox starts (PR-8.5): null until then.
  image_digest text,
  python_version text,
  package_manifest_sha256 text,
  code_text text NOT NULL,
  code_sha256 text NOT NULL CHECK(code_sha256 ~ '^[0-9a-f]{64}$'),
  -- The requested wall-clock limit (`timeout_s`) at creation; the manager's limits are merged in when it starts.
  limits jsonb NOT NULL CHECK(jsonb_typeof(limits) = 'object'),
  -- The logical folder the outputs and the log go to; `output_folder_id` once they are committed.
  output_folder text NOT NULL CHECK(output_folder ~ '^/'),
  output_folder_id uuid REFERENCES folders(id),
  status text NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
  exit_code integer,
  failure_code text CHECK(failure_code IN ('nonzero_exit','timeout','oom','output_quota_exceeded','cancelled','sandbox_lost','worker_lost','access_revoked','queue_timeout','staging_capacity_exceeded','internal')),
  stdout_bytes integer CHECK(stdout_bytes >= 0),
  stderr_bytes integer CHECK(stderr_bytes >= 0),
  -- The newest 8 KiB of each, for the tool result (the whole kept log is the log file version).
  stdout_tail text,
  stderr_tail text,
  log_file_version_id uuid REFERENCES file_versions(id),
  rejected_outputs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(rejected_outputs) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ended_at timestamptz,
  -- Set once the terminal state and every committed version were published on the workbench event stream; a terminal
  -- execution without it is published again by the next job-worker pass (a crash or a Redis failure after the commit).
  events_published_at timestamptz,
  CHECK((status IN ('succeeded','failed','cancelled')) = (ended_at IS NOT NULL)),
  CHECK(status <> 'failed' OR failure_code IS NOT NULL),
  CHECK(status <> 'succeeded' OR failure_code IS NULL)
);
CREATE INDEX sandbox_executions_workbench ON sandbox_executions(workbench_id, created_at DESC);
CREATE INDEX sandbox_executions_unpublished ON sandbox_executions(ended_at) WHERE ended_at IS NOT NULL AND events_published_at IS NULL;

-- Pinned inputs (PR-8.3): exact versions, mounted read-only at /input/<mount_name>, with their SHA-256 at the call.
CREATE TABLE sandbox_execution_inputs (
  sandbox_execution_id uuid NOT NULL REFERENCES sandbox_executions(id),
  file_version_id uuid NOT NULL REFERENCES file_versions(id),
  mount_name text NOT NULL CHECK(mount_name ~ '^[A-Za-z0-9._-]{1,128}$' AND mount_name NOT IN ('.', '..', '.platform')),
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY(sandbox_execution_id, mount_name)
);

-- Python outputs and logs are file versions created by a sandbox execution (data-model §5).
ALTER TABLE file_versions DROP CONSTRAINT file_versions_created_by_kind_check;
ALTER TABLE file_versions ADD CONSTRAINT file_versions_created_by_kind_check CHECK(created_by_kind IN ('user','agent_run','simulation_run','sandbox_execution','restore','copy'));
CREATE INDEX file_versions_created_by_execution ON file_versions(created_by_ref) WHERE created_by_kind = 'sandbox_execution';
