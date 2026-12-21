import type { ExecutionPool } from "@dsh-agent/contracts";
import { randomUUID } from "node:crypto";
import type { Sql } from "./database.js";

export interface SchedulerConfig {
  leaseSeconds: number;
  timeoutSeconds: number;
  maxActive: number;
  standardReserve?: number;
}

export interface DispatchLimits {
  userActive: number;
  tenantActive: number;
  agingSeconds: number;
}

const MAX_CLAIM_RETRIES = 6;

/**
 * Ensures slots 1..maxActive exist in run_control.active_slots.
 * Fast-paths with a read check to avoid redundant write contention under high concurrency.
 */
export async function ensureActiveSlots(tx: Sql, maxActive: number): Promise<void> {
  const existing = await tx.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM run_control.active_slots WHERE slot_id <= $1",
    [maxActive],
  );
  if (Number(existing.rows[0]?.count ?? 0) >= maxActive) return;

  await tx.query(
    "INSERT INTO run_control.active_slots(slot_id) " +
      "SELECT g FROM generate_series(1, $1::integer) AS g " +
      "ON CONFLICT (slot_id) DO NOTHING",
    [maxActive],
  );
}

/**
 * Releases any active slot currently bound to a run.
 */
export async function releaseRunSlot(tx: Sql, runId: string): Promise<void> {
  await tx.query(
    "UPDATE run_control.active_slots SET run_id = NULL, expires_at = NULL WHERE run_id = $1",
    [runId],
  );
}

/**
 * Extends the active slot expiry together with a run lease heartbeat.
 */
export async function extendRunSlot(tx: Sql, runId: string, leaseExpiresAt: unknown): Promise<void> {
  await tx.query(
    "UPDATE run_control.active_slots SET expires_at = $2 WHERE run_id = $1",
    [runId, leaseExpiresAt],
  );
}

/**
 * Claims one available slot row in run_control.active_slots without blocking other workers.
 */
async function acquireFreeSlot(tx: Sql, config: SchedulerConfig, pool: ExecutionPool): Promise<number | null> {
  const shared = config.maxActive - (config.standardReserve ?? 0);
  const maxActive = pool === "heavy" ? shared : config.maxActive;
  const order = pool === "standard" && shared < maxActive ? "DESC" : "ASC";
  const free = await tx.query<{ slot_id: number }>(
    "SELECT slot_id FROM run_control.active_slots " +
      "WHERE slot_id <= $1 AND (run_id IS NULL OR expires_at <= clock_timestamp()) " +
      "ORDER BY slot_id " + order + " FOR UPDATE SKIP LOCKED LIMIT 1",
    [maxActive],
  );
  if (free.rows[0]) {
    return Number(free.rows[0].slot_id);
  }

  // Fallback for runs that reached a terminal state outside normal slot cleanup.
  const orphaned = await tx.query<{ slot_id: number }>(
    "SELECT s.slot_id FROM run_control.active_slots s " +
      "JOIN run_control.runs r ON r.id = s.run_id " +
      "WHERE s.slot_id <= $1 AND NOT (r.state = 'running' OR (r.state = 'canceled' AND r.lease_expires_at > clock_timestamp())) " +
      "ORDER BY s.slot_id " + order + " FOR UPDATE OF s SKIP LOCKED LIMIT 1",
    [maxActive],
  );
  if (orphaned.rows[0]) {
    return Number(orphaned.rows[0].slot_id);
  }
  return null;
}

async function selectCandidate(
  tx: Sql,
  workerId: string,
  dispatch: DispatchLimits,
  affinitySeconds: number,
  skippedRunIds: string[],
  skippedTenants: string[],
  pool: ExecutionPool,
): Promise<Record<string, unknown> | null> {
  const candidate = await tx.query<Record<string, unknown>>(
    "WITH user_load AS MATERIALIZED (" +
      "SELECT tenant_id, owner_uid, count(*) AS n FROM run_control.runs " +
      "WHERE state = 'running' OR (state = 'canceled' AND lease_expires_at > clock_timestamp()) " +
      "GROUP BY tenant_id, owner_uid" +
    "), tenant_load AS (" +
      "SELECT tenant_id, sum(n) AS n FROM user_load GROUP BY tenant_id" +
    ") " +
    "SELECT r.* FROM run_control.runs r " +
    "LEFT JOIN user_load u ON u.tenant_id = r.tenant_id AND u.owner_uid = r.owner_uid " +
    "LEFT JOIN tenant_load t ON t.tenant_id = r.tenant_id " +
    "WHERE r.state = 'queued' AND ($8::text = 'mixed' OR r.execution_pool = $8) " +
      "AND NOT (r.id = ANY($6::uuid[])) " +
      "AND NOT (r.tenant_id = ANY($7::text[])) " +
      "AND COALESCE(u.n, 0) < $1 AND COALESCE(t.n, 0) < $2 " +
      "AND NOT EXISTS (" +
        "SELECT 1 FROM run_control.runs x WHERE x.session_id = r.session_id AND (" +
          "x.state = 'running' OR (x.state = 'canceled' AND x.lease_expires_at > clock_timestamp()) " +
          "OR (x.state = 'queued' AND x.enqueue_sequence < r.enqueue_sequence)" +
        ")" +
      ") " +
      "AND NOT EXISTS (" +
        "SELECT 1 FROM run_control.result_projections p JOIN run_control.runs x ON x.id = p.run_id " +
        "WHERE x.session_id = r.session_id AND p.projected_at IS NULL" +
      ") " +
      "AND ($4::boolean = false OR NOT EXISTS (" +
        "SELECT 1 FROM run_control.session_owners o " +
        "WHERE o.session_id = r.session_id AND o.worker_id <> $5 AND o.expires_at > clock_timestamp()" +
      ")) " +
    "ORDER BY " +
      "CASE WHEN r.created_at < clock_timestamp() - ($3::integer * interval '1 second') THEN 0 ELSE 1 END, " +
      "CASE WHEN r.created_at < clock_timestamp() - ($3::integer * interval '1 second') THEN r.enqueue_sequence ELSE 0 END, " +
      "COALESCE(t.n, 0), COALESCE(u.n, 0), r.enqueue_sequence " +
    "FOR UPDATE OF r SKIP LOCKED LIMIT 1",
    [
      dispatch.userActive,
      dispatch.tenantActive,
      dispatch.agingSeconds,
      affinitySeconds > 0,
      workerId,
      skippedRunIds,
      skippedTenants,
      pool,
    ],
  );
  return candidate.rows[0] ?? null;
}

async function tryFinalizeClaim(
  tx: Sql,
  chosen: Record<string, unknown>,
  slotId: number,
  workerId: string,
  config: SchedulerConfig,
  dispatch: DispatchLimits,
  affinitySeconds: number,
): Promise<Record<string, unknown> | null> {
  const runId = String(chosen.id);
  const tenantId = String(chosen.tenant_id);
  const ownerUid = String(chosen.owner_uid);
  const sessionId = String(chosen.session_id);

  // Re-verify per-tenant and per-user active counts under the tenant advisory lock.
  const counts = await tx.query<{ tenant_active: number; user_active: number }>(
    "SELECT " +
      "count(*)::integer AS tenant_active, " +
      "count(*) FILTER (WHERE owner_uid = $2)::integer AS user_active " +
    "FROM run_control.runs " +
    "WHERE tenant_id = $1 AND (state = 'running' OR (state = 'canceled' AND lease_expires_at > clock_timestamp()))",
    [tenantId, ownerUid],
  );
  if (
    Number(counts.rows[0]!.tenant_active) >= dispatch.tenantActive ||
    Number(counts.rows[0]!.user_active) >= dispatch.userActive
  ) {
    return null;
  }

  // Re-verify session FIFO order and unprojected-result barrier atomically.
  const sessionBlocked = await tx.query<{ blocked: boolean }>(
    "SELECT (" +
      "EXISTS (SELECT 1 FROM run_control.runs x WHERE x.session_id = $1 AND (" +
        "x.state = 'running' OR (x.state = 'canceled' AND x.lease_expires_at > clock_timestamp()) " +
        "OR (x.state = 'queued' AND x.enqueue_sequence < $2)" +
      ")) " +
      "OR EXISTS (SELECT 1 FROM run_control.result_projections p JOIN run_control.runs x ON x.id = p.run_id " +
        "WHERE x.session_id = $1 AND p.projected_at IS NULL)" +
    ") AS blocked",
    [sessionId, chosen.enqueue_sequence],
  );
  if (sessionBlocked.rows[0]!.blocked) {
    return null;
  }

  // Conditionally claim session affinity without acquiring a global lock.
  if (affinitySeconds > 0) {
    const affinityClaim = await tx.query<{ session_id: string }>(
      "INSERT INTO run_control.session_owners(session_id, worker_id, expires_at) " +
        "VALUES($1, $2, clock_timestamp() + ($3::integer * interval '1 second')) " +
        "ON CONFLICT (session_id) DO UPDATE " +
          "SET worker_id = EXCLUDED.worker_id, expires_at = EXCLUDED.expires_at " +
          "WHERE run_control.session_owners.worker_id = $2 " +
            "OR run_control.session_owners.expires_at <= clock_timestamp() " +
        "RETURNING session_id",
      [sessionId, workerId, affinitySeconds],
    );
    if (!affinityClaim.rows[0]) {
      return null;
    }
  }

  const updated = await tx.query<Record<string, unknown>>(
    "UPDATE run_control.runs " +
      "SET state = 'running', attempt = attempt + 1, worker_id = $2, lease_id = $3, " +
          "lease_expires_at = clock_timestamp() + ($4::integer * interval '1 second'), " +
          "deadline_at = clock_timestamp() + ($5::integer * interval '1 second'), " +
          "updated_at = now() " +
      "WHERE id = $1 AND state = 'queued' RETURNING *",
    [runId, workerId, randomUUID(), config.leaseSeconds, config.timeoutSeconds],
  );
  const row = updated.rows[0];
  if (!row) return null;

  await tx.query(
    "UPDATE run_control.active_slots SET run_id = $2, expires_at = $3 WHERE slot_id = $1",
    [slotId, runId, row.lease_expires_at],
  );
  return row;
}

/**
 * Claims the next eligible queued run without acquiring a global scheduler lock.
 *
 * Deadlock-free concurrency design:
 * - Global concurrency is enforced by acquiring one free row in run_control.active_slots (SKIP LOCKED).
 * - Per-tenant / per-user concurrency is enforced with non-blocking pg_try_advisory_xact_lock per tenant,
 *   letting distinct tenants schedule concurrently without waiting on one another.
 * - If all available candidates belong to currently-locked tenants and this transaction holds no
 *   tenant locks yet, one bounded blocking acquisition on the hottest candidate completes the claim
 *   without deadlock cycles.
 */
export async function claimNextRun(
  tx: Sql,
  workerId: string,
  config: SchedulerConfig,
  dispatch: DispatchLimits,
  affinitySeconds: number,
  pool: ExecutionPool = "mixed",
): Promise<Record<string, unknown> | null> {
  await ensureActiveSlots(tx, config.maxActive);

  const slotId = await acquireFreeSlot(tx, config, pool);
  if (slotId === null) return null;

  // Only standard work may bind a reserved row, even on a mixed worker.
  const lane = slotId > config.maxActive - (config.standardReserve ?? 0) ? "standard" : pool;

  // Guard against pre-migration active runs that may not yet hold a slot row.
  const activeCount = await tx.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM run_control.runs " +
      "WHERE state = 'running' OR (state = 'canceled' AND lease_expires_at > clock_timestamp())",
  );
  if (Number(activeCount.rows[0]!.count) >= config.maxActive) return null;

  const skippedRunIds: string[] = [];
  const skippedTenants: string[] = [];
  let heldAnyTenantLock = false;
  let contendedFallback: Record<string, unknown> | null = null;

  for (let attempt = 0; attempt < MAX_CLAIM_RETRIES; attempt++) {
    const chosen = await selectCandidate(
      tx,
      workerId,
      dispatch,
      affinitySeconds,
      skippedRunIds,
      skippedTenants,
      lane,
    );
    if (!chosen) break;

    const tenantId = String(chosen.tenant_id);
    const lockResult = await tx.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked",
      ["rc-tenant:" + tenantId],
    );
    if (!lockResult.rows[0]?.locked) {
      if (!contendedFallback) contendedFallback = chosen;
      skippedTenants.push(tenantId);
      continue;
    }

    heldAnyTenantLock = true;
    const claimed = await tryFinalizeClaim(tx, chosen, slotId, workerId, config, dispatch, affinitySeconds);
    if (claimed) return claimed;
    skippedRunIds.push(String(chosen.id));
  }

  // Only block on a single contended tenant if this transaction holds zero other tenant locks.
  if (contendedFallback && !heldAnyTenantLock) {
    const tenantId = String(contendedFallback.tenant_id);
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["rc-tenant:" + tenantId]);
    const claimed = await tryFinalizeClaim(
      tx,
      contendedFallback,
      slotId,
      workerId,
      config,
      dispatch,
      affinitySeconds,
    );
    if (claimed) return claimed;
  }

  return null;
}

/**
 * Renews hot-session ownership leases without acquiring any global lock.
 * Locks target session_owners rows in deterministic UUID order to prevent deadlocks.
 */
export async function renewSessionOwnership(
  tx: Sql,
  workerId: string,
  sessionIds: string[],
  affinitySeconds: number,
): Promise<{ sessionIds: string[]; ttlMs: number }> {
  if (sessionIds.length === 0) {
    return { sessionIds: [], ttlMs: affinitySeconds * 1000 };
  }
  const sorted = [...new Set(sessionIds)].sort();
  const result = await tx.query<{ session_id: string }>(
    "WITH targets AS (" +
      "SELECT session_id FROM run_control.session_owners " +
      "WHERE worker_id = $1 AND session_id = ANY($2::uuid[]) AND expires_at > clock_timestamp() " +
      "ORDER BY session_id FOR UPDATE" +
    ") " +
    "UPDATE run_control.session_owners o " +
      "SET expires_at = clock_timestamp() + ($3::integer * interval '1 second') " +
    "FROM targets " +
    "WHERE o.session_id = targets.session_id " +
    "RETURNING o.session_id",
    [workerId, sorted, affinitySeconds],
  );
  return {
    sessionIds: result.rows.map(r => String(r.session_id)),
    ttlMs: affinitySeconds * 1000,
  };
}
