import test from "node:test";
import assert from "node:assert/strict";
import { v7 as uuid } from "uuid";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { serviceDatabase } from "./workspace-catalog-helpers.js";
import { alice, bob, otherTenant } from "./helpers.js";

function makeRequest(actor: { uid: string; tenantId: string }, sessionId: string, messageId = uuid()) {
  return {
    eventId: uuid(),
    eventType: "conversation.message.accepted.v1" as const,
    occurredAt: new Date().toISOString(),
    producer: "dsh-agent-chat" as const,
    tenantId: actor.tenantId,
    ownerUid: actor.uid,
    sessionId,
    subjectId: messageId,
    traceId: "trace-scale",
    payload: { messageId },
  };
}

test("槽位调度器：不再依赖全局 scheduler 行锁，支持跨租户与续租无阻塞执行且严格守住上限", async t => {
  const { pg, db } = await serviceDatabase("run_control");
  t.after(() => pg.close());

  const repo = new RunRepository(
    db,
    { leaseSeconds: 30, timeoutSeconds: 120, maxActive: 3 },
    { userActive: 2, tenantActive: 2, agingSeconds: 60 },
    30,
  );

  // Enqueue 4 distinct sessions across two tenants.
  const s1 = uuid();
  const s2 = uuid();
  const s3 = uuid();
  const s4 = uuid();
  await repo.accept(makeRequest(alice, s1));
  await repo.accept(makeRequest(alice, s2));
  await repo.accept(makeRequest(bob, s3)); // Same tenant as alice (tenant-a)
  await repo.accept(makeRequest(otherTenant, s4)); // Different tenant (tenant-b)

  const c1 = await repo.claim("worker-1");
  const c2 = await repo.claim("worker-2");
  const c3 = await repo.claim("worker-3");
  assert.ok(c1 && c2 && c3, "3 global slots should all be claimable");

  // Global maxActive = 3 -> 4th claim must return null.
  assert.equal(await repo.claim("worker-4"), null);

  // Verify tenantActive = 2 was respected (at most 2 active in tenant-a, 1 in tenant-b).
  const activeByTenant = new Map<string, number>();
  for (const claimed of [c1, c2, c3]) {
    activeByTenant.set(claimed.actor.tenantId, (activeByTenant.get(claimed.actor.tenantId) ?? 0) + 1);
  }
  assert.equal(activeByTenant.get("tenant-a"), 2);
  assert.equal(activeByTenant.get("tenant-b"), 1);

  // Renew session ownership works without touching global scheduler row.
  const renewed = await repo.renewSessions("worker-1", [c1.run.sessionId]);
  assert.deepEqual(renewed.sessionIds, [c1.run.sessionId]);

  // Canceling an active run keeps its slot occupied until worker calls release().
  await repo.cancel(c1.actor, c1.run.id);
  assert.equal(await repo.claim("worker-4"), null, "Canceled run must hold slot until release");

  // Releasing frees the slot immediately for the waiting 4th run.
  await repo.release("worker-1", c1.run.id, c1.lease);
  const c4 = await repo.claim("worker-4");
  assert.ok(c4, "Released slot must immediately allow claiming the 4th queued run");
  assert.equal((await repo.queueDepth()).queuedTotal, 0);
  assert.equal((await repo.queueDepth()).activeTotal, 3);
});

test("三段式后台投递：外部网络调用在事务外执行，不占用事务连接，且重试与幂等完整", async t => {
  const { pg, db } = await serviceDatabase("run_control");
  t.after(() => pg.close());

  let activeBgTransactions = 0;
  const trackingBgDb = {
    query: db.query.bind(db),
    async transaction<T>(work: Parameters<typeof db.transaction<T>>[0]): Promise<T> {
      activeBgTransactions++;
      try {
        return await db.transaction(work);
      } finally {
        activeBgTransactions--;
      }
    },
  };

  const repo = new RunRepository(
    db,
    { leaseSeconds: 30, timeoutSeconds: 120, maxActive: 8 },
    { userActive: 2, tenantActive: 8, agingSeconds: 60 },
    0,
    trackingBgDb,
  );

  const sessionId = uuid();
  await repo.accept(makeRequest(alice, sessionId));
  const claimed = (await repo.claim("worker-bg"))!;
  await repo.finish("worker-bg", claimed.run.id, {
    ...claimed.lease,
    state: "succeeded",
    output: "final answer",
  });

  // 1. projectBatch must execute outbound HTTP deliver() with ZERO open DB transactions.
  let seenTxDuringProject = -1;
  const projStatus = await repo.projectBatch(async () => {
    seenTxDuringProject = activeBgTransactions;
  });
  assert.equal(projStatus, "projected");
  assert.equal(seenTxDuringProject, 0, "projectBatch must not hold DB transaction during outbound HTTP");

  // 2. supportBatch must execute outbound deliver() with ZERO open DB transactions.
  let seenTxDuringSupport = -1;
  const supportStatus = await repo.supportBatch(async () => {
    seenTxDuringSupport = activeBgTransactions;
  });
  assert.equal(supportStatus, "delivered");
  assert.equal(seenTxDuringSupport, 0, "supportBatch must not hold DB transaction during outbound HTTP");

  // 3. publishBatch must execute outbound NATS publish() with ZERO open DB transactions,
  //    and record partial progress cleanly if a mid-batch publish fails.
  const publishedEvents: string[] = [];
  let seenTxDuringPublish = -1;
  let calls = 0;
  await assert.rejects(
    repo.publishBatch(async (_subject, event) => {
      seenTxDuringPublish = activeBgTransactions;
      calls++;
      if (calls === 2) throw new Error("transient nats outage");
      publishedEvents.push(event.eventId);
    }),
  );
  assert.equal(seenTxDuringPublish, 0, "publishBatch must not hold DB transaction during NATS I/O");
  assert.equal(publishedEvents.length, 1, "First event published before failure must be recorded");

  // Next call should pick up remaining unpublished events without repeating the first.
  const secondBatch: string[] = [];
  const count = await repo.publishBatch(async (_subject, event) => {
    secondBatch.push(event.eventId);
  });
  assert.ok(count > 0);
  assert.ok(!secondBatch.includes(publishedEvents[0]!), "Already published event must not be re-sent");
});
