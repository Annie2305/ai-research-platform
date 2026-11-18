-- Ticket 47 (audit #2): a standalone upload is streamed while it is hashed, so its size and SHA-256 are known only
-- after the upload, while its `uploading` row must exist before it (orphan detection). They stay NULL until then;
-- a verified object always has both.
ALTER TABLE storage_objects ALTER COLUMN size DROP NOT NULL, ALTER COLUMN sha256 DROP NOT NULL;
ALTER TABLE storage_objects ADD CONSTRAINT storage_objects_verified_digest CHECK(status <> 'verified' OR (size IS NOT NULL AND sha256 IS NOT NULL));
