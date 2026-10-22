-- Preserve the legacy personal workspace and all its file/object identifiers.
ALTER TABLE workspace.workspaces ADD COLUMN project_id uuid;
ALTER TABLE workspace.workspaces DROP CONSTRAINT workspaces_tenant_id_owner_uid_key;
CREATE UNIQUE INDEX workspaces_personal_owner ON workspace.workspaces(tenant_id,owner_uid) WHERE project_id IS NULL;
CREATE UNIQUE INDEX workspaces_project_owner ON workspace.workspaces(tenant_id,owner_uid,project_id) WHERE project_id IS NOT NULL;
INSERT INTO workspace.schema_migrations(version) VALUES(3);
