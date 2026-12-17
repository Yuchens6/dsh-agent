ALTER TABLE run_control.runs ADD COLUMN execution_pool text NOT NULL DEFAULT 'standard'
  CHECK (execution_pool IN ('standard', 'heavy'));
CREATE INDEX runs_pool_queued ON run_control.runs(execution_pool, enqueue_sequence) WHERE state='queued';
CREATE INDEX outbox_published_cleanup ON run_control.outbox(published_at) WHERE published_at IS NOT NULL;
INSERT INTO run_control.schema_migrations(version) VALUES (13);
