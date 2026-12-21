CREATE TABLE run_control.memory_settings (
  tenant_id text NOT NULL, owner_uid text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  require_approval boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id,owner_uid)
);
CREATE TABLE run_control.personal_memories (
  tenant_id text NOT NULL, owner_uid text NOT NULL,
  id uuid NOT NULL, category text NOT NULL, fact_key text NOT NULL,
  content text NOT NULL, normalized text NOT NULL, priority integer NOT NULL CHECK (priority BETWEEN 1 AND 10),
  state text NOT NULL CHECK (state IN ('active','pending','removal')),
  target_id uuid, target_version integer, source_session uuid,
  version integer NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz,
  PRIMARY KEY (tenant_id,owner_uid,id),
  FOREIGN KEY (tenant_id,owner_uid) REFERENCES run_control.memory_settings(tenant_id,owner_uid),
  FOREIGN KEY (tenant_id,owner_uid,target_id) REFERENCES run_control.personal_memories(tenant_id,owner_uid,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX memory_key ON run_control.personal_memories (tenant_id,owner_uid,category,fact_key,(state='active'));
CREATE UNIQUE INDEX memory_content ON run_control.personal_memories (tenant_id,owner_uid,normalized,(state='active'));
CREATE INDEX memory_expiration ON run_control.personal_memories (tenant_id,owner_uid,expires_at) WHERE expires_at IS NOT NULL;
ALTER TABLE run_control.memory_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.memory_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE run_control.personal_memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control.personal_memories FORCE ROW LEVEL SECURITY;
CREATE POLICY personal_settings ON run_control.memory_settings
  USING (tenant_id=current_setting('dsh.memory_tenant',true) AND owner_uid=current_setting('dsh.memory_user',true));
CREATE POLICY personal_entries ON run_control.personal_memories
  USING (tenant_id=current_setting('dsh.memory_tenant',true) AND owner_uid=current_setting('dsh.memory_user',true));
INSERT INTO run_control.schema_migrations(version) VALUES (14);
