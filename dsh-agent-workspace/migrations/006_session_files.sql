-- One durable association per session/path; content stays in the shared workspace.
CREATE TABLE workspace.session_files (
  workspace_id uuid NOT NULL REFERENCES workspace.workspaces(id),
  session_id uuid NOT NULL,
  path text COLLATE "C" NOT NULL,
  last_version uuid NOT NULL,
  last_run_id uuid NOT NULL,
  last_change_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,session_id,path)
);
INSERT INTO workspace.schema_migrations(version) VALUES(6);
