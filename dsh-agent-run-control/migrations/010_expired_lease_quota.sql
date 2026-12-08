-- Bring previously queued closes for fenced, expired workers onto the same schedule.
UPDATE run_control.support_outbox AS o
SET next_attempt_at = r.lease_expires_at + interval '60 seconds'
FROM run_control.runs AS r
WHERE o.kind = 'quota-close' AND o.delivered_at IS NULL AND o.attempts = 0
  AND o.payload->>'runId' = r.id::text AND r.state = 'failed' AND r.failure_code = 'LEASE_EXPIRED'
  AND o.next_attempt_at > r.lease_expires_at + interval '60 seconds';
INSERT INTO run_control.schema_migrations(version) VALUES(10);
