import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { v7 as uuid } from "uuid";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { QuotaRepository } from "../dsh-agent-quota/src/repository.js";
import type { Database } from "../dsh-agent-run-control/src/database.js";

/**
 * Native PostgreSQL multi-connection lock contention & deadlock acceptance suite.
 *
 * Unlike PGlite, this test exercises real PostgreSQL MVCC locking, SKIP LOCKED,
 * pg_try_advisory_xact_lock, and concurrent pool connections.
 *
 * Run against a dedicated disposable PostgreSQL database:
 *   $env:PG_INTEGRATION_DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:5432/dsh_contention_test"
 *   npx tsx --test tests/pg-contention.integration.test.ts
 */
const PG_URL = process.env.PG_INTEGRATION_DATABASE_URL;

function poolToDatabase(pool: pg.Pool): Database {
  return {
    query: (sql, values) => pool.query(sql, values),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

test(
  "原生 PostgreSQL 多连接锁竞争：高并发槽位领取、跨租户调度、续租与配额预留零死锁/零穿透",
  { skip: !PG_URL, timeout: 60_000 },
  async t => {
    const pool = new pg.Pool({ connectionString: PG_URL, max: 32, connectionTimeoutMillis: 5000, statement_timeout: 15_000 });
    t.after(() => pool.end());

    const db = poolToDatabase(pool);
    // Reset schemas cleanly in the disposable test database.
    await pool.query("DROP SCHEMA IF EXISTS run_control CASCADE; CREATE SCHEMA run_control;");
    await pool.query("DROP SCHEMA IF EXISTS quota CASCADE; CREATE SCHEMA quota;");

    const runMigrations = [
      "001_initial.sql",
      "002_execution.sql",
      "003_support.sql",
      "004_usage.sql",
      "005_workflow.sql",
      "006_dispatch.sql",
      "007_progress.sql",
      "008_observability.sql",
      "009_skill_calls.sql",
      "010_expired_lease_quota.sql",
      "011_session_affinity.sql",
      "012_scalable_scheduler.sql",
      "013_execution_pool.sql", "014_personal_memory.sql",
    ];
    for (const file of runMigrations) {
      await pool.query(await readFile(new URL("../dsh-agent-run-control/migrations/" + file, import.meta.url), "utf8"));
    }

    const quotaMigrations = ["001_initial.sql", "002_usage.sql", "003_points.sql", "004_quota_counters.sql"];
    for (const file of quotaMigrations) {
      await pool.query(await readFile(new URL("../dsh-agent-quota/migrations/" + file, import.meta.url), "utf8"));
    }

    // 1. Run Control contention: 24 queued runs across 6 tenants, global maxActive = 10, tenantActive = 2.
    const runs = new RunRepository(
      db,
      { leaseSeconds: 30, timeoutSeconds: 120, maxActive: 10 },
      { userActive: 2, tenantActive: 2, agingSeconds: 60 },
      30,
    );

    const sessions: Array<{ tenantId: string; uid: string; sessionId: string }> = [];
    for (let i = 0; i < 24; i++) {
      const tenantId = `tenant-${i % 6}`;
      const uid = `user-${i}`;
      const sessionId = uuid();
      const messageId = uuid();
      sessions.push({ tenantId, uid, sessionId });
      await runs.accept({
        eventId: uuid(),
        eventType: "conversation.message.accepted.v1",
        occurredAt: new Date().toISOString(),
        producer: "dsh-agent-chat",
        tenantId,
        ownerUid: uid,
        sessionId,
        subjectId: messageId,
        traceId: `trace-${i}`,
        payload: { messageId },
      });
    }

    // Fire 24 concurrent claims across 24 distinct connections simultaneously!
    const claimedList = (
      await Promise.all(
        Array.from({ length: 24 }, async (_, idx) => {
          const workerId = `worker-${idx}`;
          const claim = await runs.claim(workerId);
          return claim ? { workerId, claim } : null;
        }),
      )
    ).filter((c): c is NonNullable<typeof c> => c !== null);

    // Must never exceed maxActive = 10 and must have zero duplicates.
    assert.equal(claimedList.length, 10, "Concurrent claims must fill exactly maxActive slots without overshoot");
    const uniqueRunIds = new Set(claimedList.map(c => c.claim.run.id));
    assert.equal(uniqueRunIds.size, 10, "Each run must be claimed at most once");

    // Verify per-tenant limit <= 2 held under real PostgreSQL concurrency.
    const perTenant = new Map<string, number>();
    for (const { claim } of claimedList) {
      perTenant.set(claim.actor.tenantId, (perTenant.get(claim.actor.tenantId) ?? 0) + 1);
    }
    for (const [tenant, count] of perTenant) {
      assert.ok(count <= 2, `Tenant ${tenant} exceeded tenantActive limit (${count} > 2)`);
    }

    // Fire concurrent renewSessions + heartbeat waves using each run's actual workerId.
    await Promise.all([
      ...claimedList.slice(0, 5).map(({ workerId, claim }) => runs.renewSessions(workerId, [claim.run.sessionId])),
      ...claimedList.slice(0, 5).map(({ workerId, claim }) => runs.heartbeat(workerId, claim.run.id, claim.lease)),
    ]);

    // 2. Quota contention: 20 concurrent reserve calls for one tenant with tenantActive = 5.
    // The first ten slots remain occupied. Add six, reserving three of the
    // new slots for ordinary work across two independent scheduler objects.
    const schedulers = Array.from({ length: 2 }, () => new RunRepository(db,
      { leaseSeconds: 30, timeoutSeconds: 120, maxActive: 16, standardReserve: 3 },
      { userActive: 2, tenantActive: 4, agingSeconds: 60 }, 0, db, new Set(["slides"])));
    for (let i = 0; i < 12; i++) {
      const messageId = uuid();
      await schedulers[i % 2]!.accept({
        eventId: uuid(), eventType: "conversation.message.accepted.v1", occurredAt: new Date().toISOString(),
        producer: "dsh-agent-chat", tenantId: "slides-"+i, ownerUid: "owner", sessionId: uuid(),
        subjectId: messageId, traceId: "slide-trace-"+i, payload: { messageId, definitionId: "slides" },
      });
    }
    const compete = async (lane: "standard" | "heavy") => (await Promise.all(
      Array.from({ length: 12 }, (_, i) => schedulers[i % 2]!.claim(lane+"-"+i, lane)))).filter(Boolean);
    assert.equal((await compete("heavy")).length, 3);
    assert.equal((await compete("standard")).length, 3);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM run_control.active_slots WHERE run_id IS NOT NULL")).rows[0]!.n, 16);

    const quota = new QuotaRepository(db, {
      userActive: 5,
      tenantActive: 5,
      userDailyOutputTokens: 5000,
      tenantDailyOutputTokens: 5000,
    });
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    const reserveOutcomes = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        quota.reserve({
          runId: uuid(),
          actor: { tenantId: "hot-tenant", uid: `u-${i}`, roles: [] },
          outputTokenBudget: 1000,
          deadlineAt,
        }),
      ),
    );
    const succeeded = reserveOutcomes.filter(r => r.status === "fulfilled");
    assert.equal(succeeded.length, 5, "Exactly 5 reserves must succeed under real PG contention");
  },
);
