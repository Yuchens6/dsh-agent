ALTER TABLE chat.attachments ADD COLUMN expires_at timestamptz;
ALTER TABLE chat.attachments ADD COLUMN purged_at timestamptz;
CREATE INDEX attachments_expiration ON chat.attachments(expires_at,id)
  WHERE expires_at IS NOT NULL AND purged_at IS NULL;
CREATE INDEX attachments_retained_digest ON chat.attachments
  (tenant_id,owner_uid,(COALESCE(file->>'attachmentId',image->>'attachmentId')))
  WHERE purged_at IS NULL;
CREATE INDEX attachments_pending_owner ON chat.attachments(tenant_id,owner_uid)
  WHERE file IS NULL AND image IS NULL;
INSERT INTO chat.schema_migrations(version) VALUES(9);
