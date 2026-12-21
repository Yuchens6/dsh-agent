import { dispatchLimit } from "../dsh-agent-api/src/dispatch.js";
import { publishRunBatch } from "../dsh-agent-run-control/src/outbox.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { eventSubject, previewShard, streamPartition } from "@dsh-agent/contracts";
import { jetstream } from "@nats-io/jetstream";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { runSlots } from "../dsh-agent-runtime-dsh/src/slots.js";
import { sharedSource } from "../dsh-agent-stream/src/shared-source.js";
import { checkedStream } from "../dsh-agent-workspace/src/storage.js";
import { isolatedBroker } from "./nats-fixture.js";
import { serviceDatabase } from "./workspace-catalog-helpers.js";
import { alice } from "./helpers.js";

function request(definitionId: string) {
  const messageId = randomUUID();
  return { eventId: randomUUID(), eventType: "conversation.message.accepted.v1", producer: "dsh-agent-chat",
    tenantId: alice.tenantId, ownerUid: alice.uid, sessionId: randomUUID(), subjectId: messageId,
    occurredAt: new Date().toISOString(), traceId: "test", payload: { messageId, definitionId } };
}

test("P2-B standard reserve applies to dedicated and mixed workers", async t => {
  const { db, pg } = await serviceDatabase("run_control");
  t.after(() => pg.close());
  const config = { leaseSeconds: 30, timeoutSeconds: 60, maxActive: 2, standardReserve: 1 };
  assert.throws(() => new RunRepository(db, { ...config, standardReserve: 2 }));
  const make = () => new RunRepository(db, config, undefined, 0, db, new Set(["slides"]));
  const a = make(), b = make();
  await a.accept(request("slides"));
  await a.accept(request("slides"));
  assert.ok(await a.claim("a", "mixed"));
  assert.equal(await b.claim("b", "heavy"), null);
  assert.equal(await b.claim("b", "mixed"), null);
  const normal = await b.accept(request("plain"));
  assert.equal((await b.claim("b", "mixed"))?.run.id, normal.id);
  assert.equal(await a.claim("c", "standard"), null);
});

test("P2-B no lease acquisition while backpressure is active", async () => {
  const stop = new AbortController();
  let probes = 0, claimed = 0, wakeups = 0;
  await runSlots({ concurrency: 1, signal: stop.signal, health() {},
    wait: async () => { wakeups++; }, claimDelay: async () => ++probes < 3 ? 5 : 0,
    claim: async () => ++claimed, execute: async () => stop.abort() });
  assert.deepEqual({ probes, claimed, wakeups }, { probes: 3, claimed: 1, wakeups: 0 });
});

test("P2-C broker-side partition and ordered replay during publisher upgrade and rollback",
  { skip: !process.env.NATS_SERVER_BIN, timeout: 20000 }, async t => {
    const { nc } = await isolatedBroker(t);
    const js = jetstream(nc), session = randomUUID(), owner = previewShard(session)%3;
    const feed = await sharedSource(nc, undefined, "DSH_EVENTS", streamPartition(owner, 3));
    try {
      let other = randomUUID();
      while (previewShard(other)%3 === owner) other = randomUUID();
      await assert.rejects(feed.source.open(alice, other), /different stream node/);
      const legacy = ["agent.events", alice.tenantId, alice.uid, session].join(".");
      const shard = eventSubject(legacy, session, true);
      const send = async (subject: string, value: number) => (await js.publish(subject, JSON.stringify({ value }))).seq;
      const seq = [await send(legacy, 1), await send(shard, 2), await send(legacy, 3), await send(shard, 4)];
      const box = await feed.source.open(alice, session, seq[0]);
      try {
        // A malformed partition suffix must never reach this node.
        await send(legacy+".s"+((previewShard(session)+1)%3), 99);
        seq.push(await send(shard, 5));
        const reader = box[Symbol.asyncIterator]();
        for (let i=1;i<5;i++) assert.deepEqual((await reader.next()).value, { sequence: seq[i], event: { value: i+1 } });
      } finally { await box.close(); }
      const newest = await feed.source.open(alice, session, undefined, true);
      try { assert.equal((await newest[Symbol.asyncIterator]().next()).value.sequence, seq[4]); }
      finally { await newest.close(); }
    } finally { await feed.close(); }
  });

test("P2-C bounded streams reject short and oversized objects and cancel an unread source", async () => {
  const source = () => Readable.from([Buffer.from("abc"), Buffer.from("def")]);
  assert.equal((await buffer(checkedStream(source(), 6))).toString(), "abcdef");
  await assert.rejects(buffer(checkedStream(source(), 5)), /exceeds/);
  await assert.rejects(buffer(checkedStream(source(), 7)), /Incomplete/);
  const idle = source(), body = checkedStream(idle, 6);
  await new Promise<void>(resolve => { body.once("close", resolve); body.destroy(); });
  assert.equal(idle.destroyed, true);
  const blocked = new PassThrough(), abort = new AbortController();
  const stalled = buffer(checkedStream(blocked, 12, abort.signal));
  abort.abort();
  await assert.rejects(stalled, { name: "AbortError" });
  assert.equal(blocked.destroyed, true);
});

test("P2-B stale empty run outbox leaves no lease and old confirm cannot release a newer owner", async t => {
  const { db, pg } = await serviceDatabase("run_control");
  t.after(() => pg.close());
  const repo = new RunRepository(db);
  const run = await repo.accept(request("plain"));
  const status = async () => (await db.query("SELECT outbox_locked_until IS NOT NULL AS held FROM run_control.runs WHERE id=$1", [run.id])).rows[0]!.held;
  const sent = await publishRunBatch({
    query: db.query,
    transaction: work => db.transaction(tx => work({
      async query<T extends Record<string, unknown>>(sql: string, params?: unknown[]) {
        const result = await tx.query<T>(sql, params);
        if (sql.startsWith("SELECT r.id")) {
          // Simulate a concurrent confirmation becoming visible to the next statement.
          await tx.query("UPDATE run_control.outbox SET published_at=now() WHERE run_id=$1", [run.id]);
        }
        return result;
      },
    })),
  }, async () => assert.fail("empty claim"));
  assert.equal(sent, 0);
  assert.equal(await status(), false);
  await db.query("UPDATE run_control.outbox SET published_at=NULL WHERE run_id=$1", [run.id]);
  await assert.rejects(repo.publishBatch(async () => {
    await db.query("UPDATE run_control.runs SET outbox_locked_until=clock_timestamp()+interval '1 minute' WHERE id=$1", [run.id]);
  }), /lease lost/);
  assert.equal(await status(), true);
  assert.equal((await db.query("SELECT published_at FROM run_control.outbox WHERE run_id=$1", [run.id])).rows[0]!.published_at, null);
});

test("P2-D Chat dispatch queues in order, skips canceled requests and releases after errors", async () => {
  const send = dispatchLimit(1);
  const signal = new AbortController().signal, canceled = new AbortController();
  const start = Promise.withResolvers<void>();
  const seen: number[] = [];
  const first = send(signal, async () => { seen.push(1); await start.promise; throw new Error("failed"); });
  const second = send(canceled.signal, async () => seen.push(2));
  const third = send(signal, async () => seen.push(3));
  canceled.abort();
  await assert.rejects(second, { name: "AbortError" });
  assert.deepEqual(seen, [1]);
  start.resolve();
  await assert.rejects(first, /failed/);
  await third;
  await send(signal, async () => seen.push(4));
  assert.deepEqual(seen, [1, 3, 4]);
});
