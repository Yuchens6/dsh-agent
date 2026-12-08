CREATE TABLE workspace.file_summaries (
  workspace_id uuid NOT NULL REFERENCES workspace.workspaces(id), path text NOT NULL,
  version uuid NOT NULL, state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','ready','failed','unsupported')),
  summary text, partial boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0, lease_id uuid, lease_until timestamptz,
  available_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,path), CHECK(summary IS NULL OR length(summary)<=600)
);
CREATE INDEX file_summary_queue ON workspace.file_summaries(available_at) WHERE state IN ('pending','running');
-- Usage is separate from the latest-version view, so overwritten versions do not erase costs.
CREATE TABLE workspace.file_summary_attempts (
  lease_id uuid PRIMARY KEY, workspace_id uuid NOT NULL, version uuid NOT NULL,
  state text NOT NULL DEFAULT 'running', model text, usage jsonb,
  started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
CREATE INDEX file_summary_attempts_pending ON workspace.file_summary_attempts(started_at) WHERE state='running';
INSERT INTO workspace.file_summaries(workspace_id,path,version)
SELECT f.workspace_id,f.path,f.blob_id FROM workspace.files f
WHERE EXISTS(SELECT 1 FROM workspace.session_files s WHERE s.workspace_id=f.workspace_id AND s.path=f.path);
INSERT INTO workspace.schema_migrations(version) VALUES(7);
