CREATE TABLE run_control.session_owners (
  session_id uuid PRIMARY KEY,
  worker_id text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX session_owners_worker ON run_control.session_owners(worker_id,expires_at);
INSERT INTO run_control.schema_migrations(version) VALUES(11);
