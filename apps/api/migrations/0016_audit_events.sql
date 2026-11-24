-- Ticket 24: append-only audit events (AR-13.4, PR-1.4, ADR-007; data-model §8). One row per audited action or
-- authorisation denial, with the request ID that caused it and its outcome. Rows are never changed or removed: a
-- trigger refuses UPDATE and DELETE, and a statement trigger refuses TRUNCATE. No foreign keys, so an event outlives
-- the user, workbench or resource it names and recording one never waits for a row lock.
CREATE TABLE audit_events (
  id uuid PRIMARY KEY,
  actor_user_id uuid,                   -- NULL only for a system actor
  actor_kind text NOT NULL CHECK(actor_kind IN ('user','agent_run','system')),
  action text NOT NULL CHECK(action ~ '^[a-z_]+(\.[a-z_]+)*$'),
  workbench_id uuid,
  resource_type text,
  resource_id text,
  outcome text NOT NULL CHECK(outcome IN ('success','denied','failed')),
  request_id text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(details) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((actor_kind = 'system') = (actor_user_id IS NULL))
);
CREATE INDEX audit_events_workbench ON audit_events(workbench_id, created_at) WHERE workbench_id IS NOT NULL;
CREATE INDEX audit_events_actor ON audit_events(actor_user_id, created_at);
CREATE INDEX audit_events_request ON audit_events(request_id) WHERE request_id IS NOT NULL;

CREATE FUNCTION audit_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit_events_append_only();
