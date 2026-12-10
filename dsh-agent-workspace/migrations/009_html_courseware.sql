ALTER TABLE workspace.files DROP CONSTRAINT files_media_type_check;
ALTER TABLE workspace.files ADD CONSTRAINT files_media_type_check
  CHECK(media_type IN ('text/plain; charset=utf-8','application/vnd.openxmlformats-officedocument.presentationml.presentation','image/png','text/html; charset=utf-8'));
INSERT INTO workspace.schema_migrations(version) VALUES(9);
