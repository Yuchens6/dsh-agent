import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { connect } from "@nats-io/transport-node";
import { AckPolicy, jetstream, jetstreamManager } from "@nats-io/jetstream";
import { brokerOptions } from "@dsh-agent/contracts";
import { prepareStreams, synchronized } from "../dsh-agent-deploy/jetstream.mjs";
import { openRequestConsumer, requestSubject, requestStream, consumerName } from "../dsh-agent-run-control/src/consumer.ts";
import { brokerSample } from "../dsh-agent-chat/src/broker-monitor.ts";
import { sharedSource } from "../dsh-agent-stream/src/shared-source.ts";

async function next(iterator, timeout = 45000) {
  let timer;
  try {
    return await Promise.race([iterator.next(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Delivery did not resume")), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

async function ports() {
  const listeners = [];
  try {
    for (let i = 0; i < 6; i++) {
      const server = createServer().listen(0, "127.0.0.1");
      listeners.push(server);
      await once(server, "listening");
    }
    return listeners.map(server => "127.0.0.1:" + server.address().port);
  } finally {
    for (const server of listeners) server.close();
  }
}

async function eventually(read, deadline = Date.now() + 25000) {
  let last;
  do {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) { last = error; }
    await pause(250);
  } while (Date.now() < deadline);
  throw last ?? new Error("Cluster did not converge");
}

test("P1 three-node JetStream: upgrade, failover, durable delivery and rejoin", {
  skip: !process.env.NATS_SERVER_BIN, timeout: 110000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-p1-nats-"));
  const addresses = await ports();
  // NATS interprets unquoted environment variables as config values.
  // A hex value starting with digits can be parsed as a number or byte size.
  const token = "client_" + randomBytes(24).toString("hex");
  const password = "route_" + randomBytes(24).toString("hex");
  const nodes = [0, 1, 2].map(i => ({
    name: "dsh-" + i, client: addresses[i], route: addresses[i+3], process: null,
  }));
  function start(node) {
    const [a,b] = nodes.filter(n => n !== node).map(n => "nats://route:" + password + "@" + n.route);
    const proc = spawn(process.env.NATS_SERVER_BIN, ["-c", "dsh-agent-deploy/nats/cluster.conf"], {
      windowsHide: true, stdio: ["ignore", "ignore", "pipe"], env: {
        ...process.env, NATS_NODE: node.name, NATS_LISTEN: node.client, NATS_ROUTE_LISTEN: node.route,
        NATS_TOKEN: token, NATS_ROUTE_PASSWORD: password, NATS_PEER_A: a, NATS_PEER_B: b,
        NATS_STORE: join(dir, node.name).replaceAll("\\", "/"),
      },
    });
    node.process = proc;
    proc.stderr.on("data", chunk => {
      if (/\[FTL\]|error parsing|invalid config|could not be parsed/i.test(chunk)) t.diagnostic(chunk.toString().replaceAll(password, "***").replaceAll(token,"***"));
    });
  }
  async function stop(node) {
    const child = node.process;
    if (child && child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.kill("SIGKILL");
      await done;
    }
  }
  const seeds = nodes.map(n => "nats://" + n.client).join(",");
  let nc, shared, messages, other;
  t.after(async () => {
    void messages?.close().catch(() => {});
    await shared?.close();
    await other?.close();
    await nc?.close();
    await Promise.all(nodes.map(stop));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  nodes.forEach(start);
  nc = await eventually(() => connect(brokerOptions(seeds, token)));
  const manager = await eventually(() => jetstreamManager(nc, { timeout: 1500 }));
  const js = jetstream(nc, { timeout: 1500 });
  await eventually(async () => {
    await prepareStreams(manager, "1");
    return true;
  });
  const subject = "agent.events.tenant.user.session";
  const first = await js.publish(subject, JSON.stringify({ n: 1 }));
  await js.publish(requestSubject, "before");
  await manager.consumers.add(requestStream, {
    durable_name: consumerName, filter_subject: requestSubject,
    ack_policy: AckPolicy.Explicit, max_ack_pending: 1, max_deliver: -1,
  });
  await prepareStreams(manager, "3");
  await prepareStreams(manager);
  await assert.rejects(prepareStreams(manager, "1"), /downgrade/);
  const backlog = brokerSample(await manager.streams.info(requestStream), await manager.streams.info("DSH_EVENTS"), 0);
  assert.equal(backlog.messages, 1);
  assert.ok(backlog.percent > 0 && Number.isFinite(backlog.oldestSeconds));
  const leader = (await manager.streams.info(requestStream)).cluster.leader;
  const lost = nodes.find(n => n.name === leader);
  other = await connect({ ...brokerOptions(["nats://" + lost.client, seeds].join(","), token), noRandomize: true });
  assert.ok(other.getServer().endsWith(lost.client));
  shared = await sharedSource(other);
  messages = await openRequestConsumer(other);
  const iterator = messages[Symbol.asyncIterator]();
  assert.equal((await next(iterator)).value.string(), "before");
  const current = await shared.source.open({tenantId:"tenant",uid:"user"}, "session", first.seq);
  const oldConnection = next(current[Symbol.asyncIterator](), 10000);
  const startTime = Date.now();
  await stop(lost);
  assert.equal((await oldConnection).done, true, "old SSE must reconnect with its cursor");
  const replacement = await eventually(async () => {
    const info = await manager.streams.info(requestStream);
    return info.cluster?.leader && info.cluster.leader !== leader && info.cluster.leader;
  });
  const fresh = await connect({ ...brokerOptions("nats://" + lost.client + "," + seeds, token), noRandomize: true });
  await fresh.close();
  const publishing = jetstream(other, { timeout: 1500 });
  await eventually(() => publishing.publish(requestSubject, "after", { msgID: "after" }));
  t.diagnostic("Leader " + leader + " -> " + replacement + ", publish confirmed after " + (Date.now()-startTime) + " ms");
  assert.equal((await manager.streams.getMessage("DSH_EVENTS", { seq: first.seq })).json().n, 1);
  const second = await eventually(() => publishing.publish(subject, JSON.stringify({ n: 2 }), { msgID: "second" }));
  await eventually(() => shared.ready());
  const sub = await shared.source.open({tenantId:"tenant",uid:"user"}, "session", first.seq);
  const events = sub[Symbol.asyncIterator]();
  assert.equal((await next(events, 10000)).value.sequence, second.seq);
  const live = await publishing.publish(subject, JSON.stringify({ n: 3 }));
  assert.equal((await next(events, 10000)).value.sequence, live.seq);
  await sub.close();
  // A single survivor cannot confirm a write on a three-replica stream.
  const follower = nodes.find(n => n !== lost && n.name !== replacement);
  await stop(follower);
  const singleton = await connect(brokerOptions("nats://" + nodes.find(n => n.name === replacement).client, token));
  try {
    await assert.rejects(jetstream(singleton, { timeout: 1500 }).publish(requestSubject, "unconfirmed", { msgID: "minority" }));
  } finally { await singleton.close(); }
  start(follower);
  start(lost);
  for (const name of [requestStream, "DSH_EVENTS"]) {
    await eventually(async () => synchronized(await manager.streams.info(name), 3));
  }
  const before = await next(iterator);
  assert.equal(before.value.string(), "before");
  before.value.ack();
  const after = await next(iterator);
  assert.equal(after.value.string(), "after");
  after.value.ack();
  // A timed out publication can still commit after quorum returns.
  // Retry with the same event ID, never assume that a timeout erased it.
  await publishing.publish(requestSubject, "unconfirmed", { msgID: "minority" });
  const retry = await next(iterator);
  assert.equal(retry.value.string(), "unconfirmed");
  retry.value.ack();
  await eventually(async () => (await manager.streams.info(requestStream)).state.messages === 0);
  assert.equal((await manager.consumers.info(requestStream, consumerName)).cluster.replicas.length, 2);
});
