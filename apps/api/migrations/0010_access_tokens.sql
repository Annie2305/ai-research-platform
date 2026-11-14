-- Ticket 17: preview and download tokens (ADR-017, security-boundaries §7). Only the SHA-256 of a token is stored.
CREATE TABLE access_tokens (
  token_sha256 text PRIMARY KEY CHECK(token_sha256 ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL REFERENCES users(id),
  file_version_id uuid NOT NULL,
  workbench_id uuid NOT NULL,
  purpose text NOT NULL CHECK(purpose IN ('preview','download')),
  expires_at timestamptz NOT NULL,
  used_at timestamptz, -- download tokens only: set once at redemption (single use)
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(file_version_id, workbench_id) REFERENCES file_versions(id, workbench_id),
  CHECK(purpose = 'download' OR used_at IS NULL)
);
CREATE INDEX access_tokens_expiry ON access_tokens(expires_at);
