-- Ticket 25: read-only resource grants (ADR-009, PR-9; data-model §2). An owner of a file's or folder's workbench
-- grants `read` on it to a user or a workbench; a folder grant covers everything below it, including what is added
-- later. Revoking sets `revoked_at` and takes effect at the next access check; nothing is deleted, and a grant is
-- never changed otherwise (a trigger refuses DELETE, TRUNCATE and any other UPDATE).
CREATE TABLE resource_grants (
  id                  uuid        PRIMARY KEY,
  owner_workbench_id  uuid        NOT NULL REFERENCES workbenches (id),
  resource_type       text        NOT NULL CHECK (resource_type IN ('file', 'folder')),
  resource_id         uuid        NOT NULL,
  grantee_type        text        NOT NULL CHECK (grantee_type IN ('user', 'workbench')),
  grantee_id          uuid        NOT NULL,
  permission          text        NOT NULL DEFAULT 'read' CHECK (permission = 'read'),
  granted_by          uuid        NOT NULL REFERENCES users (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  revoked_at          timestamptz,
  revoked_by          uuid        REFERENCES users (id),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CHECK (NOT (grantee_type = 'workbench' AND grantee_id = owner_workbench_id))
);
-- One active grant per resource and grantee.
CREATE UNIQUE INDEX resource_grants_active ON resource_grants (resource_type, resource_id, grantee_type, grantee_id) WHERE revoked_at IS NULL;
-- "What reaches this user or workbench" (every read of a resource the caller isn't a member for, shared listings).
CREATE INDEX resource_grants_grantee ON resource_grants (grantee_type, grantee_id) WHERE revoked_at IS NULL;
-- A workbench's grants (listGrants by owner).
CREATE INDEX resource_grants_owner ON resource_grants (owner_workbench_id, created_at);

CREATE FUNCTION resource_grants_revoke_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
     AND (NEW.id, NEW.owner_workbench_id, NEW.resource_type, NEW.resource_id, NEW.grantee_type, NEW.grantee_id, NEW.permission, NEW.granted_by, NEW.created_at)
         IS NOT DISTINCT FROM (OLD.id, OLD.owner_workbench_id, OLD.resource_type, OLD.resource_id, OLD.grantee_type, OLD.grantee_id, OLD.permission, OLD.granted_by, OLD.created_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'resource_grants rows are only ever revoked' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER resource_grants_revoke_only BEFORE UPDATE OR DELETE ON resource_grants
  FOR EACH ROW EXECUTE FUNCTION resource_grants_revoke_only();
CREATE TRIGGER resource_grants_no_truncate BEFORE TRUNCATE ON resource_grants
  FOR EACH STATEMENT EXECUTE FUNCTION resource_grants_revoke_only();
