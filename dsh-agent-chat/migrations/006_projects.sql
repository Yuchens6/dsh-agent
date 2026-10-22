CREATE TABLE chat.projects (
  id uuid PRIMARY KEY, tenant_id text NOT NULL, owner_uid text NOT NULL,
  name text NOT NULL, description text NOT NULL, workspace_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  idempotency_key text NOT NULL, request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,owner_uid,idempotency_key), UNIQUE(workspace_id),
  UNIQUE(id,tenant_id,owner_uid,workspace_id)
);
CREATE INDEX projects_owner_page ON chat.projects(tenant_id,owner_uid,id DESC);
ALTER TABLE chat.conversations ADD COLUMN project_id uuid;
ALTER TABLE chat.conversations ADD CONSTRAINT conversation_project_binding
  FOREIGN KEY(project_id,tenant_id,owner_uid,workspace_id)
  REFERENCES chat.projects(id,tenant_id,owner_uid,workspace_id);
CREATE INDEX conversations_project_page ON chat.conversations(tenant_id,owner_uid,project_id,id DESC);
REVOKE ALL ON chat.projects FROM PUBLIC;
INSERT INTO chat.schema_migrations(version) VALUES(6);
