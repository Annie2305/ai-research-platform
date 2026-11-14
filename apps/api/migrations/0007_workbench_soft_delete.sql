-- Keep memberships, configuration and lineage records; access checks conceal deleted workbenches.
ALTER TABLE workbenches ADD COLUMN deleted_at timestamptz;
