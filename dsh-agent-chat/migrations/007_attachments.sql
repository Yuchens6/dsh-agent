CREATE TABLE chat.attachments (
  id uuid PRIMARY KEY, tenant_id text NOT NULL, owner_uid text NOT NULL,
  idempotency_key text NOT NULL, request_hash text NOT NULL,
  image jsonb, reserved_bytes integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,owner_uid,idempotency_key)
);
CREATE INDEX attachments_owner ON chat.attachments(tenant_id,owner_uid,id);
ALTER TABLE chat.conversation_messages ADD COLUMN attachments jsonb NOT NULL DEFAULT '[]';
CREATE TABLE chat.message_attachments (
  session_id uuid NOT NULL REFERENCES chat.conversations(id),
  message_id uuid NOT NULL REFERENCES chat.conversation_messages(id),
  attachment_id uuid NOT NULL REFERENCES chat.attachments(id),
  PRIMARY KEY(message_id,attachment_id)
);
CREATE INDEX message_attachments_session ON chat.message_attachments(session_id,attachment_id);
INSERT INTO chat.schema_migrations(version) VALUES(7);
