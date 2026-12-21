-- Only the oldest unpublished row of a session carries its lease.
ALTER TABLE chat.conversation_outbox
  ADD COLUMN claim_id uuid,
  ADD COLUMN claim_until timestamptz,
  ADD COLUMN publish_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN retry_after timestamptz,
  ADD CONSTRAINT outbox_lease_pair CHECK ((claim_id IS NULL) = (claim_until IS NULL));
CREATE INDEX outbox_pending_sequence ON chat.conversation_outbox(sequence)
  WHERE published_at IS NULL;
INSERT INTO chat.schema_migrations(version) VALUES (12);
