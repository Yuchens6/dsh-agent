import test from "node:test";
import assert from "node:assert/strict";
import { v7 as uuid } from "uuid";
import {
  isRunRequestSubject,
  parseShardList,
  runRequestShardSubject,
  runRequestSubject,
  sessionShard,
} from "@dsh-agent/contracts";
import { consumeWithSessionOrder, type RequestDelivery } from "../dsh-agent-run-control/src/consumer.js";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { AdmissionError } from "../dsh-agent-chat/src/admission.js";
import { queueBackpressureGuard } from "../dsh-agent-chat/src/backpressure.js";
import { createDistributedRateLimiter } from "../dsh-agent-api/src/rate-limit.js";
import { alice, bob, database, testBinding } from "./helpers.js";

test("NATS 分片路由与并发消费：确定性哈希、范围解析与同会话严格 FIFO 保序", async () => {
  const sA = uuid();
  const sB = uuid();
  assert.equal(runRequestSubject(sA, 1), "agent.commands.run.requested.v1");
  const shardedA = runRequestSubject(sA, 16);
  assert.equal(shardedA, `agent.commands.run.requested.v1.s${sessionShard(sA, 16)}`);
  assert.equal(isRunRequestSubject(shardedA), true);
  assert.equal(isRunRequestSubject("agent.commands.run.requested.v1"), true);
  assert.equal(isRunRequestSubject("agent.events.other"), false);
  assert.equal(runRequestShardSubject(3, 16), "agent.commands.run.requested.v1.s3");
  assert.deepEqual(parseShardList("0-2,5,7-8", 16), [0, 1, 2, 5, 7, 8]);
  assert.equal(parseShardList("all", 8).length, 8);

  // Verify consumeWithSessionOrder runs distinct sessions concurrently while serializing same-session messages.
  const deliveries: RequestDelivery[] = [
    { seq: 1, subject: shardedA, json: () => ({ sessionId: sA, n: 1 }), ack() {}, nak() {} },
    { seq: 2, subject: shardedA, json: () => ({ sessionId: sA, n: 2 }), ack() {}, nak() {} },
    { seq: 3, subject: runRequestSubject(sB, 16), json: () => ({ sessionId: sB, n: 1 }), ack() {}, nak() {} },
    { seq: 4, subject: shardedA, json: () => ({ sessionId: sA, n: 3 }), ack() {}, nak() {} },
  ];

  const orderA: number[] = [];
  let concurrentPeak = 0;
  let current = 0;

  async function* stream() {
    for (const d of deliveries) yield d;
  }

  await consumeWithSessionOrder(
    stream(),
    4,
    async msg => {
      current++;
      concurrentPeak = Math.max(concurrentPeak, current);
      const payload = msg.json() as { sessionId: string; n: number };
      // First message of sA is intentionally slower to prove sA#2 waits while sB#1 runs concurrently.
      const waitMs = payload.sessionId === sA && payload.n === 1 ? 40 : 5;
      await new Promise(resolve => setTimeout(resolve, waitMs));
      if (payload.sessionId === sA) orderA.push(payload.n);
      current--;
    },
    error => {
      throw error;
    },
  );

  assert.deepEqual(orderA, [1, 2, 3], "Same-session deliveries must remain strictly ordered");
  assert.ok(concurrentPeak >= 2, "Distinct sessions should be processed concurrently");
});

test("全链路队列背压与分片出箱：超阈值拒绝新消息、放行幂等重放、支持探针降级", async t => {
  const { pg, db } = await database();
  t.after(() => pg.close());

  let queuedTotal = 10;
  let queuedTenant = 2;
  let probeCalls = 0;
  let probeDown = false;

  const guard = queueBackpressureGuard({
    runControlUrl: "http://127.0.0.1:8080",
    secret: "unused-when-probe-overridden-32-bytes",
    maxQueuedGlobal: 100,
    maxQueuedTenant: 20,
    cacheTtlMs: 200,
    failClosed: false,
    probe: async () => {
      probeCalls++;
      if (probeDown) throw new Error("probe timeout");
      return { queuedTotal, queuedTenant, activeTotal: 4, maxActive: 64 };
    },
  });

  const repo = new ChatRepository(db, testBinding, undefined, undefined, {
    runRequestShards: 16,
    checkQueueBackpressure: guard,
  });

  // Under threshold: accepted and routed to sharded subject.
  const started = await repo.start(alice, { title: "Sharded", content: "hello" }, "idem-start-1", "t1");
  const outbox = await db.query<{ subject: string }>(
    "SELECT subject FROM chat.conversation_outbox WHERE session_id=$1 AND subject LIKE 'agent.commands.run.requested.v1.%'",
    [started.session.id],
  );
  assert.equal(outbox.rows.length, 1);
  assert.equal(outbox.rows[0]!.subject, runRequestSubject(started.session.id, 16));
  assert.equal(probeCalls, 1);

  // Exceed tenant threshold after cache expires -> rejects new message with 429 AdmissionError.
  await new Promise(resolve => setTimeout(resolve, 220));
  queuedTenant = 25;
  await assert.rejects(
    repo.send(alice, started.session.id, "blocked msg", "idem-msg-2", "t2"),
    (err: unknown) => err instanceof AdmissionError && err.statusCode === 429,
  );

  // Idempotent replay of the already accepted start message must still succeed under backpressure!
  const replayed = await repo.start(alice, { title: "Sharded", content: "hello" }, "idem-start-1", "t1");
  assert.equal(replayed.session.id, started.session.id);

  // Probe outage with failClosed=false degrades gracefully so Chat stays available.
  await new Promise(resolve => setTimeout(resolve, 220));
  probeDown = true;
  const acceptedDuringOutage = await repo.send(alice, started.session.id, "degraded ok", "idem-msg-3", "t3");
  assert.equal(acceptedDuringOutage.content, "degraded ok");
});

test("API 跨副本分布式限流：支持共享计数器并在共享存储不可用时自动降级本地限流", async () => {
  const sharedCounts = new Map<string, number>();
  let sharedHealthy = true;

  const sharedCounter = {
    async increment(key: string, windowMs: number) {
      if (!sharedHealthy) throw new Error("redis down");
      const next = (sharedCounts.get(key) ?? 0) + 1;
      sharedCounts.set(key, next);
      return { count: next, ttlMs: windowMs };
    },
    close() {},
  };

  // Two simulated API replicas sharing the same distributed counter.
  const replica1 = createDistributedRateLimiter({ userLimitPerWindow: 2, tenantLimitPerWindow: 3, shared: sharedCounter });
  const replica2 = createDistributedRateLimiter({ userLimitPerWindow: 2, tenantLimitPerWindow: 3, shared: sharedCounter });

  assert.equal((await replica1.check(alice)).allowed, true);
  assert.equal((await replica2.check(alice)).allowed, true);
  const blockedAlice = await replica1.check(alice);
  assert.equal(blockedAlice.allowed, false);
  assert.ok(blockedAlice.retryAfterSeconds >= 1);

  // Bob in same tenant consumes the 3rd tenant slot, then 4th request hits tenant limit.
  assert.equal((await replica2.check(bob)).allowed, true);
  assert.equal((await replica1.check(bob)).allowed, false);

  // Simulate Redis outage -> degrades safely to local fallback limiter without crashing requests.
  sharedHealthy = false;
  const degraded1 = await replica1.check(bob);
  assert.equal(degraded1.allowed, true);
  const degraded2 = await replica1.check(bob);
  assert.equal(degraded2.allowed, true);
  const degraded3 = await replica1.check(bob);
  assert.equal(degraded3.allowed, false, "Local fallback must still enforce per-user limit");
});
