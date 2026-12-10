-- Migration 012: Scalable scheduler (slot-based leasing, session affinity decoupling,
-- non-blocking background delivery leases, and covering partial indexes).

CREATE TABLE IF NOT EXISTS run_control.active_slots (
  slot_id integer PRIMARY KEY CHECK (slot_id > 0),
  run_id uuid UNIQUE REFERENCES run_control.runs(id),
  expires_at timestamptz
);

CREATE INDEX IF NOT EXISTS active_slots_free
  ON run_control.active_slots (slot_id)
  WHERE run_id IS NULL;

CREATE INDEX IF NOT EXISTS active_slots_expiry
  ON run_control.active_slots (expires_at)
  WHERE run_id IS NOT NULL;

-- Partial indexes to keep queued/active candidate lookups fast without full scans.
CREATE INDEX IF NOT EXISTS runs_queued_session
  ON run_control.runs (session_id, enqueue_sequence)
  WHERE state = 'queued';

CREATE INDEX IF NOT EXISTS runs_active_session
  ON run_control.runs (session_id)
  WHERE state IN ('running', 'canceled');

CREATE INDEX IF NOT EXISTS projections_pending_run
  ON run_control.result_projections (run_id)
  WHERE projected_at IS NULL;

-- Short-lived in-flight leases allow background workers to release DB connections
-- before performing outbound HTTP or NATS I/O.
ALTER TABLE run_control.result_projections
  ADD COLUMN IF NOT EXISTS locked_until timestamptz;

ALTER TABLE run_control.support_outbox
  ADD COLUMN IF NOT EXISTS locked_until timestamptz;

ALTER TABLE run_control.runs
  ADD COLUMN IF NOT EXISTS outbox_locked_until timestamptz;

CREATE INDEX IF NOT EXISTS result_projections_due
  ON run_control.result_projections (next_attempt_at)
  WHERE projected_at IS NULL;

CREATE INDEX IF NOT EXISTS support_outbox_due
  ON run_control.support_outbox (next_attempt_at, id)
  WHERE delivered_at IS NULL;

INSERT INTO run_control.schema_migrations(version) VALUES(12)
  ON CONFLICT (version) DO NOTHING;
