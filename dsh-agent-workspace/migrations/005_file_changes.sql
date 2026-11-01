-- Content snapshots are separate from object versions so normal blob GC remains unchanged.
CREATE TABLE workspace.file_changes (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace.workspaces(id),
  path text NOT NULL,
  source text NOT NULL CHECK(source IN ('agent','user')),
  run_id uuid, attempt integer,
  kind text NOT NULL CHECK(kind IN ('added','modified','deleted','unchanged')),
  before_version uuid, after_version uuid,
  before_bytes integer NOT NULL, after_bytes integer NOT NULL,
  before_media_type text, after_media_type text,
  diff_status text NOT NULL CHECK(diff_status IN ('text','binary','expired','unchanged')),
  before_text text, after_text text,
  snapshot_bytes integer NOT NULL DEFAULT 0 CHECK(snapshot_bytes >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((source='agent' AND run_id IS NOT NULL AND attempt IS NOT NULL AND attempt > 0) OR (source='user' AND run_id IS NULL AND attempt IS NULL)),
  CHECK (before_bytes >= 0 AND after_bytes >= 0),
  CHECK (before_text IS NULL OR octet_length(before_text)<=65536),
  CHECK (after_text IS NULL OR octet_length(after_text)<=65536)
);
CREATE INDEX file_changes_workspace_page ON workspace.file_changes(workspace_id,id DESC);
CREATE INDEX file_changes_run_page ON workspace.file_changes(workspace_id,run_id,id DESC);
CREATE INDEX file_changes_snapshots ON workspace.file_changes(workspace_id,id DESC) WHERE diff_status='text';
INSERT INTO workspace.schema_migrations(version) VALUES(5);
