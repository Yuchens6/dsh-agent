CREATE TABLE run_control.teaching_materials (
  tenant_id text NOT NULL,
  owner_uid text NOT NULL,
  id uuid NOT NULL,
  ingest_key text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  status text NOT NULL CHECK (status IN ('indexed','pending','verified','rejected')),
  entry jsonb NOT NULL,
  reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,owner_uid,id),
  UNIQUE (tenant_id,owner_uid,ingest_key)
);
CREATE INDEX teaching_materials_recent ON run_control.teaching_materials(tenant_id,owner_uid,updated_at DESC,id);
ALTER TABLE run_control.teaching_materials ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.teaching_materials FORCE ROW LEVEL SECURITY;
CREATE POLICY material_owner ON run_control.teaching_materials USING (
  tenant_id=current_setting('objects.tenant',true) AND owner_uid=current_setting('objects.uid',true)
  AND current_setting('objects.space',true)='teaching'
);
INSERT INTO run_control.schema_migrations(version) VALUES(19);
