-- Personal resources may be explicitly reused between this teacher's projects.
CREATE TABLE run_control.teaching_preferences (
  tenant_id text NOT NULL, owner_uid text NOT NULL, id uuid NOT NULL, version integer NOT NULL,
  scope_key text NOT NULL, fact_key text NOT NULL, data jsonb NOT NULL,
  PRIMARY KEY (tenant_id,owner_uid,id), UNIQUE(tenant_id,owner_uid,scope_key,fact_key)
);
CREATE TABLE run_control.teaching_assets (
  tenant_id text NOT NULL, owner_uid text NOT NULL, id uuid NOT NULL, version integer NOT NULL,
  favorite boolean NOT NULL DEFAULT false, archived boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id,owner_uid,id)
);
CREATE TABLE run_control.teaching_asset_versions (
  tenant_id text NOT NULL, owner_uid text NOT NULL, id uuid NOT NULL, version integer NOT NULL,
  metadata jsonb NOT NULL, content jsonb NOT NULL,
  PRIMARY KEY (tenant_id,owner_uid,id,version),
  FOREIGN KEY (tenant_id,owner_uid,id) REFERENCES run_control.teaching_assets
);
ALTER TABLE run_control.teaching_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.teaching_preferences FORCE ROW LEVEL SECURITY;
CREATE POLICY resource_owner ON run_control.teaching_preferences USING (
  tenant_id=current_setting('objects.tenant',true) AND owner_uid=current_setting('objects.uid',true)
  AND current_setting('objects.space',true)='teaching'
);
ALTER TABLE run_control.teaching_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.teaching_assets FORCE ROW LEVEL SECURITY;
CREATE POLICY resource_owner ON run_control.teaching_assets USING (
  tenant_id=current_setting('objects.tenant',true) AND owner_uid=current_setting('objects.uid',true)
  AND current_setting('objects.space',true)='teaching'
);
ALTER TABLE run_control.teaching_asset_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.teaching_asset_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY resource_owner ON run_control.teaching_asset_versions USING (
  tenant_id=current_setting('objects.tenant',true) AND owner_uid=current_setting('objects.uid',true)
  AND current_setting('objects.space',true)='teaching'
);
INSERT INTO run_control.schema_migrations(version) VALUES(18);
