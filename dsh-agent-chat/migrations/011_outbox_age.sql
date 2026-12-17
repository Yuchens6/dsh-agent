CREATE INDEX outbox_pending_age ON chat.conversation_outbox (created_at)
  WHERE published_at IS NULL;
INSERT INTO chat.schema_migrations(version) VALUES (11);
