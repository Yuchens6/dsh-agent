import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { brokerOptions } from "@dsh-agent/contracts";
import { brokerPressure, pressureEnv } from "../dsh-agent-chat/src/broker-pressure.js";
import { oldestOutbox } from "../dsh-agent-chat/src/broker-monitor.js";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { AdmissionError } from "../dsh-agent-chat/src/admission.js";
import { requestWorkers } from "../dsh-agent-run-control/src/request-workers.js";
import { consumeWithSessionOrder } from "../dsh-agent-run-control/src/consumer.js";
import { alice, database, testBinding } from "./helpers.js";

const healthy = { percent: 5, oldestSeconds: 0, messages: 1, outboxSeconds: 0, missingReplicas: 0 };

test("NATS seeds use one transport, reject credentials and blanks, preserve legacy single URL", () => {
  const server = "nats://127.0.0.1:4222";
  assert.deepEqual(brokerOptions(server,"token").servers, [server]);
  assert.deepEqual(brokerOptions([server," nats://b",server].join(","),"token").servers, [server, "nats://b"]);
  for (const invalid of ["", server + ",", server + ",tls://b", "nats://user:secret@server", "http://server", "nats://server/path"]) {
    assert.throws(() => brokerOptions(invalid, "token"), /NATS seed/);
  }
});

test("P1 local pressure hysteresis, stale probes, recovery and disabled mode", () => {
  let now = 1000;
  const guard = brokerPressure(pressureEnv.parse({}), () => now);
  const check = guard.check;
  assert.throws(check, AdmissionError);
  guard.record({ ...healthy, missingReplicas: 1 }, now);
  check();
  for (const pressure of [{percent:90}, {oldestSeconds:30}, {outboxSeconds:10}]) {
    guard.record({ ...healthy, ...pressure }, now);
    assert.throws(check, { statusCode: 429, retryAfter: 3 });
    guard.record({ ...healthy, percent:81 }, now);
    assert.throws(check, AdmissionError);
    guard.record({ ...healthy, percent:80 }, now);
    check();
  }
  guard.failed();
  now += 9999;
  check();
  now++;
  assert.throws(check, AdmissionError);
  assert.equal(guard.metrics().broker_probe_stale, 1);
  assert.equal(guard.metrics().broker_rejected_total, 8);
  guard.record(healthy, now);
  check();
  brokerPressure(pressureEnv.parse({CHAT_BROKER_GUARD:"false"})).check();
  assert.throws(() => brokerPressure(pressureEnv.parse({CHAT_BROKER_STOP_PERCENT:80})));
});

test("P1 backlog rejects new work but permits replay, draining and subsequent recovery", async t => {
  const { pg, db } = await database();
  t.after(() => pg.close());
  const guard = brokerPressure(pressureEnv.parse({}));
  const repo = new ChatRepository(db, testBinding, undefined, undefined, { checkBroker: guard.check });
  const payload = { title: "test", content: "first" };
  guard.record(healthy, Date.now());
  const started = await repo.start(alice, payload, "start-key", "trace");
  const id = started.session.id;
  const sent = await repo.send(alice, id, "second", "second-key", "trace");
  await pg.exec("UPDATE chat.conversation_outbox SET created_at=now()-interval '12 seconds'");
  guard.record({ ...healthy, outboxSeconds: await oldestOutbox(db) }, Date.now());
  await assert.rejects(repo.start(alice, payload, "another-key", "trace"), AdmissionError);
  await assert.rejects(repo.send(alice, id, "third", "third-key", "trace"), AdmissionError);
  assert.deepEqual(await repo.start(alice, payload, "start-key", "trace"), started);
  assert.deepEqual(await repo.send(alice, id, "second", "second-key", "trace"), sent);
  await assert.rejects(repo.send(alice, id, "changed", "second-key", "trace"), {code:"IDEMPOTENCY_CONFLICT"});
  await assert.rejects(repo.publishBatch(async () => { throw new Error("broker lost"); }), /broker lost/);
  assert.ok(await oldestOutbox(db) >= 10);
  await repo.publishBatch(async () => {});
  assert.equal(await oldestOutbox(db), 0);
  guard.record(healthy, Date.now());
  await repo.send(alice, id, "third", "third-key", "trace");
});

test("P1 a closed shard restarts independently and clean shutdown does not reopen it", async () => {
  const stopped = new AbortController();
  const opened = new Map<string,number>();
  const workers = requestWorkers({ shardCount: 2, shards: [0,1], maxAckPending: 1 }, stopped.signal,
    async ({ label }) => {
      const count = (opened.get(label) ?? 0) + 1;
      opened.set(label, count);
      const end = Promise.withResolvers<void>();
      return {
        async close() { end.resolve(); },
        async *[Symbol.asyncIterator]() {
          if (label === "s0" && count === 1) return;
          await end.promise;
        },
      };
    }, async () => {}, () => {}, 2);
  try {
    for (let i = 0; i < 100 && opened.get("s0") !== 2; i++) await pause(5);
    assert.ok(workers.ready());
    assert.equal(opened.get("s1"), 1);
    assert.equal(opened.get("s0"), 2);
  } finally { stopped.abort(); await workers.done; }
  assert.equal(workers.ready(), false);
});

test("P1 broken pull waits for in-flight DB admission before restarting", async () => {
  let finished = false;
  async function* broken() {
    yield { seq: 1, subject: "test", json: () => ({}), ack() {}, nak() {} };
    throw new Error("disconnected");
  }
  await assert.rejects(consumeWithSessionOrder(broken(), 2, async () => {
    await pause(10);
    finished = true;
  }, () => {}), /disconnected/);
  assert.ok(finished);
});
