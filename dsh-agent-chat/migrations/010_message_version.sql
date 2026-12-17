-- Older writers may omit the pin until the Chat rollout is complete.
ALTER TABLE chat.conversation_messages ADD COLUMN agent_definition_version integer
  CHECK (agent_definition_version > 0);
UPDATE chat.conversation_messages m SET agent_definition_version=c.agent_definition_version
  FROM chat.conversations c WHERE m.session_id=c.id AND m.role='user';
INSERT INTO chat.schema_migrations(version) VALUES (10);
