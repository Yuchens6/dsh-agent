ALTER TABLE chat.attachments ADD COLUMN file jsonb;
ALTER TABLE chat.attachments ADD COLUMN media_type text;
ALTER TABLE chat.attachments ADD CONSTRAINT attachment_one_kind CHECK (
  (image IS NULL OR file IS NULL) AND ((file IS NULL) = (media_type IS NULL))
);
INSERT INTO chat.schema_migrations(version) VALUES(8);
