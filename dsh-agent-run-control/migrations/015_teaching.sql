CREATE TABLE run_control.qinghe_designs (
  tenant_id text NOT NULL, owner_uid text NOT NULL, workspace_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 0, data jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY(tenant_id,owner_uid,workspace_id)
);
CREATE TABLE run_control.qinghe_versions (
  tenant_id text NOT NULL, owner_uid text NOT NULL, workspace_id uuid NOT NULL,
  revision integer NOT NULL, action text NOT NULL, change jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,owner_uid,workspace_id,revision),
  FOREIGN KEY(tenant_id,owner_uid,workspace_id) REFERENCES run_control.qinghe_designs
);
ALTER TABLE run_control.qinghe_designs ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.qinghe_designs FORCE ROW LEVEL SECURITY;
ALTER TABLE run_control.qinghe_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.qinghe_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY design_scope ON run_control.qinghe_designs USING
  (tenant_id=current_setting('qinghe.tenant',true) AND owner_uid=current_setting('qinghe.uid',true)
    AND workspace_id::text=current_setting('qinghe.workspace',true));
CREATE POLICY history_scope ON run_control.qinghe_versions USING
  (tenant_id=current_setting('qinghe.tenant',true) AND owner_uid=current_setting('qinghe.uid',true)
    AND workspace_id::text=current_setting('qinghe.workspace',true));
INSERT INTO run_control.schema_migrations(version) VALUES(15);
