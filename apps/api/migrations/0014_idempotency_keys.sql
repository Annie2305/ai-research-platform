-- Ticket 38: Idempotency-Key on creating operations (AR-11.4; data-model §8). One row per (user, operation, key).
-- While the first request runs, the row is a claim: owner_token is set and locked_until is renewed by that request
-- (a crashed request's claim lapses). When it succeeds, the row keeps the request's per-field digests and the response
-- until expires_at. A failed request deletes its claim, so it can be retried with the same key.
CREATE TABLE idempotency_keys (
  actor_user_id uuid NOT NULL REFERENCES users(id),
  endpoint text NOT NULL,              -- the contract operationId, e.g. createWorkbench
  key text NOT NULL CHECK(char_length(key) BETWEEN 8 AND 128),
  request_sha256 text CHECK(request_sha256 ~ '^[0-9a-f]{64}$'),
  request_fields jsonb,                -- field name → SHA-256 of its value (never the values)
  response_ref jsonb,                  -- { status, body } with body as the exact JSON text sent
  owner_token uuid,
  locked_until timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(actor_user_id, endpoint, key),
  CHECK((response_ref IS NULL) = (owner_token IS NOT NULL)),
  CHECK((response_ref IS NULL) = (locked_until IS NOT NULL)),
  CHECK((response_ref IS NULL) = (request_sha256 IS NULL)),
  CHECK((response_ref IS NULL) = (request_fields IS NULL))
);
CREATE INDEX idempotency_keys_expiry ON idempotency_keys(expires_at);
-- Renewal, guard and hold find a claim by its owner token.
CREATE INDEX idempotency_keys_owner ON idempotency_keys(owner_token) WHERE owner_token IS NOT NULL;
