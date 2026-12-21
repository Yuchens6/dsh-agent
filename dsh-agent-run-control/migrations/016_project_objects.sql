CREATE TABLE run_control.object_projects (
  tenant_id text NOT NULL, owner_uid text NOT NULL, workspace_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 0, binding jsonb,
  PRIMARY KEY(tenant_id,owner_uid,workspace_id)
);
ALTER TABLE run_control.object_projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.object_projects FORCE ROW LEVEL SECURITY;
CREATE POLICY object_owner ON run_control.object_projects USING (
  tenant_id=current_setting('objects.tenant',true) AND owner_uid=current_setting('objects.uid',true)
  AND workspace_id::text=current_setting('objects.workspace',true)
);

CREATE TABLE run_control.object_entries (
  tenant_id text NOT NULL, owner_uid text NOT NULL, workspace_id uuid NOT NULL,
  id uuid NOT NULL, category text NOT NULL CHECK(category IN ('node','task')), data jsonb NOT NULL,
  PRIMARY KEY(tenant_id,owner_uid,workspace_id,id),
  FOREIGN KEY(tenant_id,owner_uid,workspace_id) REFERENCES run_control.object_projects(tenant_id,owner_uid,workspace_id)
);
ALTER TABLE run_control.object_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.object_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY object_owner ON run_control.object_entries USING (
  tenant_id=current_setting('objects.tenant',true) AND owner_uid=current_setting('objects.uid',true)
  AND workspace_id::text=current_setting('objects.workspace',true)
);

CREATE TABLE run_control.object_history (
  tenant_id text NOT NULL, owner_uid text NOT NULL, workspace_id uuid NOT NULL,
  revision integer NOT NULL, action text NOT NULL, id uuid, summary text NOT NULL, snapshot jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,owner_uid,workspace_id,revision),
  FOREIGN KEY(tenant_id,owner_uid,workspace_id) REFERENCES run_control.object_projects(tenant_id,owner_uid,workspace_id)
);
ALTER TABLE run_control.object_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.object_history FORCE ROW LEVEL SECURITY;
CREATE POLICY object_owner ON run_control.object_history USING (
  tenant_id=current_setting('objects.tenant',true) AND owner_uid=current_setting('objects.uid',true)
  AND workspace_id::text=current_setting('objects.workspace',true)
);
INSERT INTO run_control.schema_migrations(version) VALUES(16);
