-- Ticket 22: simulation jobs (AR-6, data-model §6, ADR-024). PostgreSQL is the authority for job state; the
-- job-worker is the only process that talks to the simulator. A `simulation` job is `queued` until the simulator
-- reports it running; `simulator_run_id` is set once the simulator has accepted it.
CREATE TABLE jobs (
  id uuid PRIMARY KEY,
  workbench_id uuid NOT NULL REFERENCES workbenches(id),
  type text NOT NULL CHECK(type IN ('agent_run','simulation','python_execution','storage_pack','storage_gc')),
  status text NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
  -- submitSimulation's Idempotency-Key, scoped like the wrapper's (`<operation>:<user>:<key>`, any workbench) and kept
  -- until idempotency_expires_at (24 h), so a retry after a crash between the commit and the stored result finds the
  -- job instead of adding one. An expired key is cleared when it is reused.
  idempotency_key text,
  idempotency_expires_at timestamptz,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(payload) = 'object'),
  -- Submissions so far; a transient infrastructure failure resubmits until max_attempts (AR-6.4).
  attempt integer NOT NULL DEFAULT 0 CHECK(attempt >= 0),
  -- The attempt last sent (set in the fenced transaction just before the submit POST). A job with no run ID whose
  -- submitted_attempt equals attempt was sent with an unknown outcome; otherwise its current attempt was never sent.
  submitted_attempt integer CHECK(submitted_attempt >= 1 AND submitted_attempt <= attempt),
  max_attempts integer NOT NULL DEFAULT 3 CHECK(max_attempts >= 1),
  progress double precision CHECK(progress BETWEEN 0 AND 1),
  timeout_at timestamptz,
  -- Held by one job-worker (lease_owner, a token per claim) while it works on one step of the job; renewed while the
  -- step runs, checked before every write, released only by its owner. An expired lease lets another worker continue.
  lease_until timestamptz,
  lease_owner uuid,
  -- Round-robin and backoff (AR-6.4): workers take the least recently worked job that is due.
  polled_at timestamptz,
  next_attempt_at timestamptz,
  -- Consecutive transient simulator failures (unreachable, 5xx); bounded, then `simulator_unavailable`.
  transient_failures integer NOT NULL DEFAULT 0 CHECK(transient_failures >= 0),
  -- Authoritative cancel request (ADR-022, AR-6.7).
  cancel_requested_at timestamptz,
  -- What the executor said about the request: accepted, or rejected (`not_cancellable`, or a simulator without cancel).
  cancel_status text CHECK(cancel_status IN ('accepted','rejected')),
  failure_code text,
  error jsonb CHECK(error IS NULL OR jsonb_typeof(error) = 'object'),
  created_by_user uuid NOT NULL REFERENCES users(id),
  agent_run_id uuid REFERENCES agent_runs(id),
  tool_execution_id uuid REFERENCES tool_executions(id),
  request_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ended_at timestamptz,
  CHECK((idempotency_key IS NULL) = (idempotency_expires_at IS NULL)),
  CHECK((status = 'failed') = (failure_code IS NOT NULL)),
  CHECK((status IN ('succeeded','failed','cancelled')) = (ended_at IS NOT NULL)),
  CHECK(cancel_status IS NULL OR cancel_requested_at IS NOT NULL)
);
CREATE INDEX jobs_active ON jobs(type, polled_at NULLS FIRST, created_at) WHERE status IN ('queued','running');
CREATE INDEX jobs_workbench ON jobs(workbench_id, created_at DESC);
CREATE UNIQUE INDEX jobs_idempotency_key ON jobs(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX jobs_agent_run ON jobs(agent_run_id) WHERE agent_run_id IS NOT NULL;

-- Comment in 0002: the foreign key comes with the jobs table.
ALTER TABLE tool_executions ADD CONSTRAINT tool_executions_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id);

CREATE TABLE simulation_runs (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL UNIQUE REFERENCES jobs(id),
  workbench_id uuid NOT NULL REFERENCES workbenches(id),
  -- Null for direct API submissions (submitSimulation).
  tool_execution_id uuid REFERENCES tool_executions(id),
  initiated_by_user uuid NOT NULL REFERENCES users(id),
  label text CHECK(label IS NULL OR char_length(label) BETWEEN 1 AND 200),
  -- From the simulator once it has accepted the run (X-Simulator-Version / Run.simulator_version).
  simulator_version text,
  simulator_run_id text,
  parameters jsonb NOT NULL CHECK(jsonb_typeof(parameters) = 'object'),
  -- Logical folder the outputs are committed to.
  output_folder text NOT NULL CHECK(output_folder ~ '^/'),
  status text NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
  error jsonb CHECK(error IS NULL OR jsonb_typeof(error) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ended_at timestamptz,
  CHECK((status IN ('succeeded','failed','cancelled')) = (ended_at IS NOT NULL))
);
CREATE INDEX simulation_runs_workbench ON simulation_runs(workbench_id, created_at DESC);

-- Pinned inputs (PR-7.2): exact version IDs and their SHA-256 at submission.
CREATE TABLE simulation_run_inputs (
  simulation_run_id uuid NOT NULL REFERENCES simulation_runs(id),
  file_version_id uuid NOT NULL REFERENCES file_versions(id),
  input_name text NOT NULL CHECK(input_name ~ '^[A-Za-z0-9._-]{1,128}$'),
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY(simulation_run_id, input_name)
);

-- The simulator's identity and parameter schema, refreshed by the job-worker (the API can't reach the simulator).
-- Submissions are validated against it; without a row, submission answers 503 simulator_unavailable.
CREATE TABLE simulator_capabilities (
  backend text PRIMARY KEY,
  capabilities jsonb NOT NULL CHECK(jsonb_typeof(capabilities) = 'object'),
  refreshed_at timestamptz NOT NULL DEFAULT now()
);

-- Simulation outputs are file versions created by a simulation run (data-model §5).
ALTER TABLE file_versions DROP CONSTRAINT file_versions_created_by_kind_check;
ALTER TABLE file_versions ADD CONSTRAINT file_versions_created_by_kind_check CHECK(created_by_kind IN ('user','agent_run','simulation_run','restore','copy'));
CREATE INDEX file_versions_created_by_ref ON file_versions(created_by_ref) WHERE created_by_kind = 'simulation_run';
