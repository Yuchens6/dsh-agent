DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'workspace'
      AND t.relname = 'file_changes'
      AND c.contype = 'c'
      AND (pg_get_constraintdef(c.oid) LIKE '%before_text%' OR pg_get_constraintdef(c.oid) LIKE '%after_text%')
  LOOP
    EXECUTE format('ALTER TABLE workspace.file_changes DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;
INSERT INTO workspace.schema_migrations(version) VALUES(10);
