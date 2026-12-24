-- The ledger owns both project types. Extra categories are legal only inside teaching.
ALTER TABLE run_control.object_entries DROP CONSTRAINT object_entries_category_check;
ALTER TABLE run_control.object_entries ADD CONSTRAINT object_entries_category_check
  CHECK (category IN ('node','task') OR
    (space='teaching' AND category IN ('class','evidence','point','feedback','approval')));
CREATE INDEX object_entries_category ON run_control.object_entries
  (tenant_id,owner_uid,workspace_id,space,category,ordinal);

-- A fenced read must go through the same owner policies even when Redis holds the data.
ALTER TABLE run_control.object_projects ADD COLUMN cache_token uuid NOT NULL DEFAULT gen_random_uuid();
CREATE FUNCTION run_control.rotate_project_token() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $rotate$
BEGIN
  NEW.cache_token=gen_random_uuid();
  RETURN NEW;
END $rotate$;
CREATE TRIGGER project_cache_token BEFORE UPDATE ON run_control.object_projects
  FOR EACH ROW EXECUTE FUNCTION run_control.rotate_project_token();
ALTER TABLE run_control.object_projects ENABLE ALWAYS TRIGGER project_cache_token;

-- Keep original import keys for replay. Use canonical JSONB to identify the edited record.
-- Run under the schema owner's transaction and exclusive ALTER lock.
ALTER TABLE run_control.teaching_materials NO FORCE ROW LEVEL SECURITY;
ALTER TABLE run_control.teaching_materials ADD COLUMN content_key bytea, ADD COLUMN merged_into uuid;
CREATE FUNCTION run_control.material_key() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.content_key=sha256(convert_to(NEW.entry::text,'UTF8'));
  RETURN NEW;
END $$;
CREATE TRIGGER teaching_material_key BEFORE INSERT OR UPDATE ON run_control.teaching_materials
  FOR EACH ROW EXECUTE FUNCTION run_control.material_key();
UPDATE run_control.teaching_materials SET entry=entry;
WITH ranked AS (
  SELECT tenant_id,owner_uid,id,first_value(id) OVER (
    PARTITION BY tenant_id,owner_uid,content_key
    ORDER BY CASE status WHEN 'verified' THEN 0 WHEN 'pending' THEN 1 WHEN 'indexed' THEN 2 ELSE 3 END,
      updated_at DESC,id) AS winner FROM run_control.teaching_materials
)
UPDATE run_control.teaching_materials m SET merged_into=r.winner
FROM ranked r WHERE m.id=r.id AND m.tenant_id=r.tenant_id AND m.owner_uid=r.owner_uid AND r.id<>r.winner;
ALTER TABLE run_control.teaching_materials ALTER COLUMN content_key SET NOT NULL;
CREATE UNIQUE INDEX teaching_material_unique_content ON run_control.teaching_materials
  (tenant_id,owner_uid,content_key) WHERE merged_into IS NULL;
ALTER TABLE run_control.teaching_materials FORCE ROW LEVEL SECURITY;
INSERT INTO run_control.schema_migrations(version) VALUES(20);
