-- 0002: chat sessions, the Pi transcript, agent runs and tool executions (data-model.md §4, ADR-013, ADR-022; ticket 10).

CREATE TABLE chat_sessions (
  id            uuid        PRIMARY KEY,
  workbench_id  uuid        NOT NULL REFERENCES workbenches (id),
  -- The creator. Sessions are private to them (PR-3.2).
  user_id       uuid        NOT NULL REFERENCES users (id),
  title         text        NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- Set by deleteSession (soft delete, contract 0.4.2): the session leaves the list and can't be continued,
  -- but its transcript and runs stay for lineage and audit.
  archived_at   timestamptz
);

-- "My sessions in this workbench" (listMySessions), newest first.
CREATE INDEX chat_sessions_owner_idx ON chat_sessions (workbench_id, user_id, created_at DESC) WHERE archived_at IS NULL;

CREATE TABLE agent_runs (
  id                       uuid        PRIMARY KEY,
  session_id               uuid        NOT NULL REFERENCES chat_sessions (id),
  workbench_id             uuid        NOT NULL REFERENCES workbenches (id),
  user_id                  uuid        NOT NULL REFERENCES users (id),
  -- Nullable until ticket 13 creates agent_config_versions; that migration backfills it, adds the foreign key and
  -- makes it NOT NULL (data-model §4). Ticket 10 runs a fixed development configuration.
  agent_config_version_id  uuid,
  status                   text        NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  failure_code             text        CHECK (failure_code IN ('worker_lost', 'context_exceeded', 'config_invalid', 'identity_mismatch', 'provider_error', 'internal')),
  -- Authoritative cancel request (ADR-022). Set and honoured by ticket 11.
  cancel_requested_at      timestamptz,
  -- Renewed by the agent-worker while it runs; an expired lease means worker_lost (ticket 11).
  lease_until              timestamptz,
  usage                    jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(usage) = 'object'),
  -- The run's last Redis Stream event ID (SSE cursor).
  last_event_cursor        text,
  request_id               text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  started_at               timestamptz,
  ended_at                 timestamptz,
  CHECK ((status = 'failed') = (failure_code IS NOT NULL)),
  CHECK ((status IN ('succeeded', 'failed', 'cancelled')) = (ended_at IS NOT NULL))
);

-- At most one active run per session (R-05, ADR-022). A second send while one is active violates this index.
CREATE UNIQUE INDEX agent_runs_one_active_per_session ON agent_runs (session_id) WHERE status IN ('queued', 'running');
CREATE INDEX agent_runs_session_idx ON agent_runs (session_id, created_at);

CREATE TABLE session_transcript_entries (
  id          uuid        PRIMARY KEY,
  session_id  uuid        NOT NULL REFERENCES chat_sessions (id),
  seq         bigint      NOT NULL CHECK (seq > 0),
  run_id      uuid        NOT NULL REFERENCES agent_runs (id),
  turn_index  integer     NOT NULL CHECK (turn_index >= 0),
  -- `system` is added to data-model §4's list (pi-integration §9.1 finding 1): Pi can put system messages that
  -- declare tool changes into the transcript. The run's leading system prompt is not stored; it is rebuilt from
  -- the run's configuration at every run.
  entry_kind  text        NOT NULL CHECK (entry_kind IN ('system', 'user', 'assistant', 'tool_result', 'platform_interruption')),
  status      text        NOT NULL CHECK (status IN ('provisional', 'committed', 'repaired')),
  -- Exactly one pi-agent-core AgentMessage (ADR-013).
  message     jsonb       NOT NULL CHECK (jsonb_typeof(message) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, seq)
);

CREATE INDEX session_transcript_entries_run_idx ON session_transcript_entries (run_id, turn_index);

-- Append-only (data-model §4): the only update allowed is a status transition provisional → committed | repaired.
CREATE FUNCTION session_transcript_entries_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'session_transcript_entries is append-only' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.session_id IS DISTINCT FROM OLD.session_id OR NEW.seq IS DISTINCT FROM OLD.seq
     OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.turn_index IS DISTINCT FROM OLD.turn_index
     OR NEW.entry_kind IS DISTINCT FROM OLD.entry_kind OR NEW.message IS DISTINCT FROM OLD.message
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'session_transcript_entries is append-only: only status may change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status = 'provisional' AND NEW.status IN ('committed', 'repaired')) THEN
    RAISE EXCEPTION 'session_transcript_entries: status % cannot become %', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER session_transcript_entries_append_only
  BEFORE UPDATE OR DELETE ON session_transcript_entries
  FOR EACH ROW EXECUTE FUNCTION session_transcript_entries_append_only();

-- The v0.2 `messages` table as a read-model view (ADR-013): user entries and committed or repaired assistant text.
CREATE VIEW messages AS
SELECT
  e.session_id,
  e.seq,
  e.message ->> 'role' AS role,
  CASE
    WHEN jsonb_typeof(e.message -> 'content') = 'string' THEN e.message ->> 'content'
    ELSE (
      SELECT string_agg(block ->> 'text', E'\n\n' ORDER BY ord)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.message -> 'content') = 'array' THEN e.message -> 'content' ELSE '[]'::jsonb END)
        WITH ORDINALITY AS blocks (block, ord)
      WHERE block ->> 'type' = 'text'
    )
  END AS text,
  e.run_id,
  e.created_at
FROM session_transcript_entries e
WHERE e.entry_kind = 'user' OR (e.entry_kind = 'assistant' AND e.status IN ('committed', 'repaired'));

CREATE TABLE tool_executions (
  id              uuid        PRIMARY KEY,
  agent_run_id    uuid        NOT NULL REFERENCES agent_runs (id),
  tool_call_id    text        NOT NULL,
  tool_id         text        NOT NULL,
  tool_version    text        NOT NULL,
  turn_index      integer     NOT NULL CHECK (turn_index >= 0),
  input           jsonb       NOT NULL,
  status          text        NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'blocked', 'cancelled', 'interrupted')),
  error_code      text,
  result_summary  jsonb,
  -- References jobs (run_python); the foreign key comes with the jobs table.
  job_id          uuid,
  started_at      timestamptz NOT NULL DEFAULT now(),
  ended_at        timestamptz,
  UNIQUE (agent_run_id, tool_call_id)
);
