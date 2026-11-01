ALTER TABLE workspace.files ADD COLUMN media_type text NOT NULL DEFAULT 'text/plain; charset=utf-8'
  CHECK(media_type IN ('text/plain; charset=utf-8','application/vnd.openxmlformats-officedocument.presentationml.presentation'));
CREATE TABLE workspace.presentation_exports (
  workspace_id uuid NOT NULL REFERENCES workspace.workspaces(id), job_id uuid NOT NULL,
  run_scope text NOT NULL, metadata jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,job_id)
);
INSERT INTO workspace.schema_migrations(version) VALUES(4);
