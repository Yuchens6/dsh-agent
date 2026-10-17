CREATE TABLE IF NOT EXISTS web.browser_sessions (
  id_hash text PRIMARY KEY,
  encrypted_payload text NOT NULL,
  expires_at bigint NOT NULL,
  retry_at bigint
);
CREATE INDEX IF NOT EXISTS browser_sessions_expiry ON web.browser_sessions(expires_at);
CREATE INDEX IF NOT EXISTS browser_sessions_retry ON web.browser_sessions(retry_at) WHERE retry_at IS NOT NULL;
REVOKE ALL ON web.browser_sessions FROM PUBLIC;
