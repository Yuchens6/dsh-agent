import type { Principal } from "@dsh-agent/contracts";
import type { Sql } from "./database.js";
import { ServiceError } from "./errors.js";

export interface ReservationPolicy {
  userActive: number;
  tenantActive: number;
  userDailyOutputTokens: number;
  tenantDailyOutputTokens: number;
}

type Request = {
  actor: Principal;
  runId: string;
  deadlineAt: string;
  outputTokenBudget: number;
  billingModel?: { name: string; provider: string };
};

// The run primary key arbitrates both duplicate requests and close-before-
// reserve tombstones. Conflicts wait for the winner before reading its price.
export async function beginReservation(tx: Sql, data: Request) {
  const { runId, actor, deadlineAt, outputTokenBudget } = data;
  const inserted = await tx.query(
    "INSERT INTO quota.reservations(run_id,tenant_id,owner_uid,budget,day,deadline_at) " +
    "SELECT $1,$2,$3,$4,(statement_timestamp() AT TIME ZONE 'UTC')::date,$5::timestamptz " +
    "WHERE $5::timestamptz > statement_timestamp() AND $5::timestamptz <= statement_timestamp()+interval '3700 seconds' " +
    "ON CONFLICT DO NOTHING RETURNING day::text",
    [runId, actor.tenantId, actor.uid, outputTokenBudget, deadlineAt],
  );
  if (inserted.rows[0]) return String(inserted.rows[0].day);

  const previous = (await tx.query(
    "SELECT r.*,r.deadline_at>clock_timestamp() AS valid,p.price FROM quota.reservations r " +
    "LEFT JOIN quota.points_runs p ON p.run_id=r.run_id WHERE r.run_id=$1", [runId],
  )).rows[0];
  if (!previous) throw new ServiceError(409, "INVALID_STATE");
  if (previous.tenant_id !== actor.tenantId || previous.owner_uid !== actor.uid) {
    throw new ServiceError(409, "IDEMPOTENCY_CONFLICT");
  }
  if (previous.closed || !previous.valid) throw new ServiceError(409, "INVALID_STATE");
  const price = previous.price as { model: string; provider: string } | null;
  if (Number(previous.budget) !== outputTokenBudget ||
      new Date(previous.deadline_at as string).toISOString() !== deadlineAt ||
      (price && (price.model !== data.billingModel?.name || price.provider !== data.billingModel?.provider))) {
    throw new ServiceError(409, "IDEMPOTENCY_CONFLICT");
  }
  return null;
}

export async function chargeUserBudget(tx: Sql, data: Request, day: string, limit: number | null) {
  const { actor, outputTokenBudget: budget } = data;
  if (limit !== null && budget > limit) throw new ServiceError(429, "QUOTA_EXCEEDED");
  const result = await tx.query(
    "INSERT INTO quota.user_daily_totals(tenant_id,owner_uid,day,reserved_tokens) VALUES($1,$2,$3,$4) " +
    "ON CONFLICT (tenant_id,owner_uid,day) DO UPDATE " +
    "SET reserved_tokens=quota.user_daily_totals.reserved_tokens+EXCLUDED.reserved_tokens " +
    "WHERE $5::bigint IS NULL OR quota.user_daily_totals.reserved_tokens+EXCLUDED.reserved_tokens <= $5 " +
    "RETURNING reserved_tokens", [actor.tenantId, actor.uid, day, budget, limit],
  );
  if (!result.rows.length) throw new ServiceError(429, "QUOTA_EXCEEDED");
}

export async function admitTenant(tx: Sql, data: Request, day: string, policy: ReservationPolicy, enforceDaily: boolean) {
  const { actor, outputTokenBudget: budget, deadlineAt } = data;
  const limit = enforceDaily ? policy.tenantDailyOutputTokens : null;
  if (limit !== null && budget > limit) throw new ServiceError(429, "QUOTA_EXCEEDED");
  // Acquire the tenant lock last. Only one statement remains before commit.
  // It needs a fresh READ COMMITTED snapshot after waiting for a competitor.
  await tx.query("INSERT INTO quota.tenants VALUES($1) ON CONFLICT DO NOTHING", [actor.tenantId]);
  await tx.query("SELECT tenant_id FROM quota.tenants WHERE tenant_id=$1 FOR UPDATE", [actor.tenantId]);
  const admitted = (await tx.query(`
    WITH load AS (
      SELECT count(*) AS total, count(*) FILTER (WHERE owner_uid=$2) AS personal
      FROM quota.reservations
      WHERE tenant_id=$1 AND NOT closed AND deadline_at > statement_timestamp()
    ), charged AS (
      INSERT INTO quota.tenant_daily_totals(tenant_id,day,reserved_tokens)
      SELECT $1,$3::date,$4::bigint FROM load WHERE total <= $5 AND personal <= $6
      ON CONFLICT (tenant_id,day) DO UPDATE
      SET reserved_tokens=quota.tenant_daily_totals.reserved_tokens+EXCLUDED.reserved_tokens
      WHERE $7::bigint IS NULL OR quota.tenant_daily_totals.reserved_tokens+EXCLUDED.reserved_tokens <= $7
      RETURNING reserved_tokens
    )
    SELECT EXISTS(SELECT 1 FROM charged) AS accepted, $8::timestamptz > statement_timestamp() AS valid`,
    [actor.tenantId, actor.uid, day, budget, policy.tenantActive, policy.userActive, limit, deadlineAt],
  )).rows[0]!;
  if (!admitted.valid) throw new ServiceError(409, "INVALID_STATE");
  // The counts include our own provisional row. Any rejection rolls back
  // that row, the per-user counter, and the points hold together.
  if (!admitted.accepted) throw new ServiceError(429, "QUOTA_EXCEEDED");
}
