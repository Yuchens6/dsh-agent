-- The space is selected by the service, never by the caller. Existing rows are generic.
ALTER TABLE run_control.object_entries DROP CONSTRAINT object_entries_tenant_id_owner_uid_workspace_id_fkey;
ALTER TABLE run_control.object_history DROP CONSTRAINT object_history_tenant_id_owner_uid_workspace_id_fkey;
ALTER TABLE run_control.object_projects DROP CONSTRAINT object_projects_pkey,
  ADD COLUMN space text NOT NULL DEFAULT 'generic';
ALTER TABLE run_control.object_entries DROP CONSTRAINT object_entries_pkey,
  ADD COLUMN space text NOT NULL DEFAULT 'generic',
  ADD COLUMN ordinal integer NOT NULL DEFAULT 0,
  ALTER COLUMN id TYPE text USING id::text;
ALTER TABLE run_control.object_history DROP CONSTRAINT object_history_pkey,
  ADD COLUMN space text NOT NULL DEFAULT 'generic', ALTER COLUMN id TYPE text USING id::text;
ALTER TABLE run_control.object_projects ADD PRIMARY KEY(tenant_id,owner_uid,workspace_id,space);
ALTER TABLE run_control.object_entries ADD PRIMARY KEY(tenant_id,owner_uid,workspace_id,space,id),
  ADD FOREIGN KEY(tenant_id,owner_uid,workspace_id,space) REFERENCES run_control.object_projects;
ALTER TABLE run_control.object_history ADD PRIMARY KEY(tenant_id,owner_uid,workspace_id,space,revision),
  ADD FOREIGN KEY(tenant_id,owner_uid,workspace_id,space) REFERENCES run_control.object_projects;
CREATE POLICY object_space ON run_control.object_projects AS RESTRICTIVE USING (space=current_setting('objects.space',true));
CREATE POLICY object_space ON run_control.object_entries AS RESTRICTIVE USING (space=current_setting('objects.space',true));
CREATE POLICY object_space ON run_control.object_history AS RESTRICTIVE USING (space=current_setting('objects.space',true));
INSERT INTO run_control.schema_migrations(version) VALUES(17);
