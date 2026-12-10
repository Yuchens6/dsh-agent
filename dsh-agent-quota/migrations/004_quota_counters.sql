-- Migration 004: Covering indexes and incremental daily budget tables to avoid
-- full-history reservation scans and decouple close() from tenant-level locks.

CREATE INDEX IF NOT EXISTS quota_active_tenant_user
  ON quota.reservations (tenant_id, owner_uid, deadline_at)
  WHERE NOT closed;

CREATE INDEX IF NOT EXISTS quota_daily_tenant_user_budget
  ON quota.reservations (tenant_id, day, owner_uid)
  INCLUDE (budget);

CREATE TABLE IF NOT EXISTS quota.tenant_daily_totals (
  tenant_id text NOT NULL,
  day date NOT NULL,
  reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  PRIMARY KEY (tenant_id, day)
);

CREATE TABLE IF NOT EXISTS quota.user_daily_totals (
  tenant_id text NOT NULL,
  owner_uid text NOT NULL,
  day date NOT NULL,
  reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  PRIMARY KEY (tenant_id, owner_uid, day)
);

-- Backfill any existing reservations into the incremental counter tables idempotently.
INSERT INTO quota.tenant_daily_totals (tenant_id, day, reserved_tokens)
SELECT tenant_id, day, COALESCE(SUM(budget), 0)
FROM quota.reservations
GROUP BY tenant_id, day
ON CONFLICT (tenant_id, day) DO UPDATE
  SET reserved_tokens = EXCLUDED.reserved_tokens;

INSERT INTO quota.user_daily_totals (tenant_id, owner_uid, day, reserved_tokens)
SELECT tenant_id, owner_uid, day, COALESCE(SUM(budget), 0)
FROM quota.reservations
GROUP BY tenant_id, owner_uid, day
ON CONFLICT (tenant_id, owner_uid, day) DO UPDATE
  SET reserved_tokens = EXCLUDED.reserved_tokens;

INSERT INTO quota.schema_migrations VALUES (4)
  ON CONFLICT (version) DO NOTHING;
