ALTER TABLE chat.conversations ADD COLUMN task_id uuid;
ALTER TABLE chat.conversations ADD CONSTRAINT task_requires_project CHECK (task_id IS NULL OR project_id IS NOT NULL);
INSERT INTO chat.schema_migrations(version) VALUES(13);
