import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { ExecutionInput, PublicEvent, previewSubject } from "@dsh-agent/contracts";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { previewIngress } from "../dsh-agent-run-control/src/preview.js";
import { previewWindow } from "../dsh-agent-runtime-dsh/src/preview-window.js";
import { modelGate } from "../dsh-agent-runtime-dsh/src/model-gate.js";
import { idleQueue } from "../dsh-agent-runtime-dsh/src/wake.js";
import { createReporters } from "../dsh-agent-runtime-dsh/src/reporting.js";
import type { RuntimeClient } from "../dsh-agent-runtime-dsh/src/client.js";
import { Fanout } from "../dsh-agent-stream/src/fanout.js";
import { connectionLifetime } from "../dsh-agent-stream/src/lifetime.js";
import { pruneEvents } from "../dsh-agent-database/src/retention.js";
import { serviceDatabase, definition } from "./workspace-catalog-helpers.js";
import { alice, bob } from "./helpers.js";

function request(definitionId: string) {
  const messageId = randomUUID();
  return { eventId: randomUUID(), eventType: "conversation.message.accepted.v1", producer: "dsh-agent-chat",
    tenantId: alice.tenantId, ownerUid: alice.uid, sessionId: randomUUID(), subjectId: messageId,
    occurredAt: new Date().toISOString(), traceId: "test", payload: { messageId, definitionId } };
}

test("P0 execution lanes, committed wake only, read-only previews, cancellation fences and retention", async t => {
  const { db, pg } = await serviceDatabase("run_control");
  t.after(() => pg.close());
  const wakes: string[] = [];
  const repo = new RunRepository(db, undefined, undefined, 0, db, new Set(["slides"]), pool => wakes.push(pool));
  const heavy = request("slides"), ordinary = request(definition.id);
  const job = await repo.accept(heavy);
  await repo.accept(heavy);
  assert.equal(await repo.claim("a","standard"), null);
  const run = await repo.accept(ordinary);
  assert.deepEqual(wakes, ["heavy","standard"]);
  const claim = (await repo.claim("a","standard"))!;
  assert.equal(claim.run.id, run.id);
  assert.equal((await repo.claim("b","heavy"))!.run.id, job.id);
  const { messageId, sessionId } = run;
  const input = ExecutionInput.parse({ runId: run.id, capturedAt: new Date().toISOString(), definition,
    context: { sessionId, messageId, binding: { workspaceId: randomUUID(), agentDefinitionId: definition.id, agentDefinitionVersion: 1 },
      truncated: false, messages: [{ id: messageId, sessionId, role: "user", content: "Hello", createdAt: new Date().toISOString() }] } });
  await repo.input("a",run.id,claim.lease,async () => input);
  const events: PublicEvent[] = [], saved: string[] = [];
  const ingress = previewIngress(db, { publish(subject, data) {
    assert.equal(subject, previewSubject(sessionId));
    events.push(PublicEvent.parse(JSON.parse(data.toString())));
  } }, { async save(scope) { saved.push(scope); } });
  const window = previewWindow(() => 5);
  const send = (worker = "a", call = 1) => ingress(worker, run.id, { lease: claim.lease, ...window(call,"文") });
  await assert.rejects(send(), /LEASE_LOST/);
  await repo.reportUsage("a",run.id,claim.lease,{ phase:"started", call:1 });
  await assert.rejects(send("foreign"), /LEASE_LOST/);
  const counts = async () => (await db.query("SELECT progress_sequence,progress_bytes," +
    "(SELECT count(*)::int FROM run_control.progress_receipts) receipts,(SELECT count(*)::int FROM run_control.outbox) events " +
    "FROM run_control.runs WHERE id=$1",[run.id])).rows[0];
  const before = await counts();
  const generate = previewWindow(() => 10);
  for (let i=0; i<100; i++) await ingress("a",run.id,{ lease:claim.lease, ...generate(1,"文") });
  assert.deepEqual(await counts(),before);
  assert.equal(events.length,100);
  assert.deepEqual(saved,[alice.tenantId+"."+alice.uid+"."+sessionId]);
  const reliable = { lease:claim.lease,sequence:1,report:{ kind:"files" } };
  await repo.reportProgress("a",run.id,reliable);
  await repo.reportProgress("a",run.id,reliable);
  assert.equal((await counts())?.receipts,1);
  await repo.cancel(alice, run.id);
  await assert.rejects(send(), /LEASE_LOST/);
  await db.query("UPDATE run_control.runs SET updated_at=now()-interval '10 days' WHERE id=$1",[run.id]);
  await db.query("UPDATE run_control.outbox SET published_at=now()-interval '10 days' WHERE run_id=$1",[run.id]);
  await pruneEvents(db,"run_control",7);
  assert.equal((await counts())?.receipts,0);
  assert.ok((await db.query("SELECT * FROM run_control.outbox WHERE run_id=$1",[job.id])).rows.length);
});

test("P0 local model permits span a call only, survive usage retry, release on stop", async () => {
  const gate = modelGate(1, {});
  const cancel = new AbortController();
  const usage: string[] = [], reliable: number[] = [];
  const client = {
    async usage(_claim: unknown, value:{ phase:string }) {
      usage.push(value.phase);
      if (usage.length===1) throw new Error("temporary");
    },
    async progress(_claim: unknown, seq: number) { reliable.push(seq); },
    async preview() { throw new Error("lost preview"); },
  } as unknown as RuntimeClient;
  const reporter = createReporters(client, {} as never, cancel.signal, () => {}, gate);
  await reporter.reportUsage({phase:"started", call:1});
  await assert.rejects(gate.acquire(AbortSignal.timeout(35), () => {}));
  await reporter.reportProgress({kind:"text",call:1,text:"draft"});
  await reporter.reportProgress({kind:"files"});
  await reporter.reportUsage({phase:"finished",call:1,tokens:null});
  const release = await gate.acquire(AbortSignal.timeout(200), () => {});
  await release(); await release();
  assert.deepEqual(usage,["started","started","finished"]);
  assert.deepEqual(reliable,[1]);
  assert.throws(() => modelGate(1,{MODEL_GLOBAL_CONCURRENCY:"1"}),/REDIS/);
});

test("P0 wake queue, renewable owner-scoped connection and slow reader isolation", async () => {
  const queue = idleQueue(), stop = new AbortController();
  let woke = 0;
  const pair = [1,2].map(()=>queue.wait(2000, stop.signal).then(()=>woke++));
  queue.notify(); await wait(10); assert.equal(woke,1);
  stop.abort(); await Promise.all(pair);
  const exp = Math.floor(Date.now()/1000)+30;
  const life = connectionLifetime(alice,"s",exp,()=>{});
  assert.equal(life.renew(bob,"s",exp+10),false);
  assert.equal(life.renew(alice,"other",exp+10),false);
  assert.equal(life.renew(alice,"s",exp+10),true);
  life.stop();
  const hub = new Fanout(), slow = hub.join("a",()=>{}), fast = hub.join("a",()=>{});
  const reader = fast[Symbol.asyncIterator]();
  for (let i=1;i<=150;i++) {
    hub.send("a",{ sequence:i,event:{} },100);
    assert.equal((await reader.next()).value?.sequence,i);
  }
  assert.equal(slow.closed,true);
  assert.equal(fast.closed,false);
  hub.close();
});
