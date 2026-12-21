import { channel } from "node:diagnostics_channel";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { z } from "zod";
import { jetstream } from "@nats-io/jetstream";
import { eventSubject, streamPartition, previewShard, type PublicEvent, type Principal } from "@dsh-agent/contracts";
import type { Database } from "@dsh-agent/database";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { chatClient } from "../dsh-agent-api/src/chat-client.js";
import { createChatApp } from "../dsh-agent-chat/src/app.js";
import { serviceVerifier, capabilitySigner } from "../dsh-agent-chat/src/auth.js";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { consumeWithSessionOrder, openRequestConsumer, processRequest } from "../dsh-agent-run-control/src/consumer.js";
import { createStreamApp } from "../dsh-agent-stream/src/app.js";
import { capabilityVerifier } from "../dsh-agent-stream/src/auth.js";
import { sharedSource } from "../dsh-agent-stream/src/shared-source.js";
import { isolatedBroker } from "./nats-fixture.js";

const count = z.coerce.number().int().min(1).max(10000);
const burst = z.enum(["true","false"]).default("false").parse(process.env.LOAD_BURST) === "true";
const recover = burst && z.enum(["true","false"]).default("false").parse(process.env.LOAD_RECOVER) === "true";
const users = count.default(100).parse(process.env.LOAD_USERS);
const concurrency = Math.min(users, count.default(64).parse(process.env.LOAD_CONCURRENCY));
const modelMs = z.coerce.number().int().min(0).max(30000).default(20).parse(process.env.LOAD_MODEL_MS);
const listen = { host: "127.0.0.1", port: 0, backlog: 2048 };
const summary = (values: number[]) => {
  values.sort((a,b) => a-b);
  const p = (n: number) => Math.round(values[Math.ceil(n * values.length)-1] ?? 0);
  return { count: values.length, p50: p(.5), p95: p(.95), p99: p(.99), max: p(1) };
};

test("P2-D isolated dialogue pipeline", { timeout: 1800000 }, async t => {
  const connectionString = process.env.PG_INTEGRATION_DATABASE_URL;
  if (!connectionString || new URL(connectionString).username !== "bench") throw new Error("Use test:load:p2d");
  const pool = new pg.Pool({ connectionString, max: 32, statement_timeout: 10000, connectionTimeoutMillis: 5000 });
  t.after(() => pool.end());
  let queries = 0;
  const db: Database = {
    query: (sql, params) => { queries++; return pool.query(sql, params); },
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work({ query: (sql, params) => { queries++; return client.query(sql, params); } });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    },
  };
  for (const name of ["chat", "run-control"]) {
    await pool.query("CREATE SCHEMA " + name.replace("-", "_"));
    const path = new URL("../dsh-agent-" + name + "/migrations/", import.meta.url);
    for (const file of (await readdir(path)).filter(f => f.endsWith(".sql")).sort()) {
      await pool.query(await readFile(new URL(file, path), "utf8"));
    }
  }

  const { nc } = await isolatedBroker(t);
  const js = jetstream(nc);
  const key = randomUUID()+randomUUID(), cap = randomUUID()+randomUUID();
  const chats = new ChatRepository(db, async () => { throw new Error("Use seeded sessions"); });
  const runs = new RunRepository(db, { leaseSeconds: 60, timeoutSeconds: 120, maxActive: 16, standardReserve: 2 });
  const chat = createChatApp({ repository: chats, authenticate: serviceVerifier(key),
    signCapability: capabilitySigner(cap), ready: async () => {} });
  const chatStatuses: Record<string, number> = {};
  const transport: Record<string, number> = {};
  let sampling = burst;
  chat.addHook("onResponse", async (_req, reply) => {
    if (sampling) chatStatuses[reply.statusCode] = (chatStatuses[reply.statusCode] ?? 0) + 1;
  });
  const failures = channel("undici:request:error");
  const sample = (event: unknown) => {
    if (!sampling) return;
    const code = (event as { error?: { code?:string } }).error?.code ?? "unknown";
    transport[code] = (transport[code] ?? 0) + 1;
  };
  failures.subscribe(sample);
  t.after(() => { failures.unsubscribe(sample); });
  const chatUrl = await chat.listen(listen);
  let authenticated = 0;
  const identity = async (header?: string): Promise<Principal> => {
    if (!/^Bearer load-\d+$/.test(header ?? "")) throw new Error("Synthetic identities only");
    authenticated++;
    return { uid: header!.slice(7), tenantId: "load-company", roles: ["user"] };
  };
  const apiCapacity = count.default(512).parse(process.env.LOAD_API_CAPACITY);
  const api = createApiApp({ maxInFlight: apiCapacity, authenticate: identity, chat: chatClient(chatUrl, key) });
  const url = await api.listen(listen);
  const nodes: { app: ReturnType<typeof createStreamApp>; events: Awaited<ReturnType<typeof sharedSource>>; url: string }[] = [];
  for (let i=0; i<2; i++) {
    const events = await sharedSource(nc, undefined, "DSH_EVENTS", streamPartition(i, 2));
    const app = createStreamApp({ source: events.source, maxConnections: users,
      authenticate: async header => ({ actor: await identity(header), expiresAt: Date.now()/1000+600 }),
      verifyCapability: capabilityVerifier(cap) });
    nodes.push({ app, events, url: await app.listen(listen) });
  }
  t.after(async () => {
    for (const { app, events } of nodes) { await app.close(); await events.close(); }
    await api.close(); await chat.close();
  });
  const sessions = (await pool.query<{ id:string; owner_uid:string }>(
    "INSERT INTO chat.conversations(id,tenant_id,owner_uid,title,agent_definition_id,agent_definition_version,workspace_id,idempotency_key,request_hash) " +
    "SELECT gen_random_uuid(),'load-company','load-'||n,'synthetic','document-agent',1,gen_random_uuid(),'load-key-'||n,repeat('0',64) FROM generate_series(1,$1::integer) n RETURNING id,owner_uid",
    [users])).rows;
  const publish = async (subject: string, event: PublicEvent) => {
    await js.publish(eventSubject(subject, event.sessionId, true), JSON.stringify(event), { msgID: event.eventId });
  };
  const errors: string[] = [];
  const fail = (error: unknown) => { errors.push(error instanceof Error ? error.message.slice(0,160) : "unknown"); };
  const consumer = await openRequestConsumer(nc, { maxAckPending: 16 });
  let stopped = false;
  const jobs = [consumeWithSessionOrder(consumer, 16, msg => processRequest(runs, msg), fail).catch(fail)];
  function workers(n: number, action: (id: string) => Promise<unknown>) {
    for (let i=0; i<n; i++) jobs.push((async () => {
      while (!stopped && !errors.length) if (!await action("worker-"+i)) await pause(10);
    })().catch(fail));
  }
  workers(4, () => chats.publishBatch(publish));
  workers(4, () => runs.publishBatch(publish));
  workers(4, async () => (await runs.projectBatch(async (actor, id, result) => {
    await chats.appendAssistant(actor, id, result);
  })) !== "idle");
  const started = new Map<string, number>();
  const claimed: number[] = [], accepted: number[] = [], first: number[] = [], text: number[] = [], completed: number[] = [];
  workers(8, async worker => {
    const claim = await runs.claim(worker, "standard");
    if (!claim) return false;
    claimed.push(performance.now() - started.get(claim.run.sessionId)!);
    await pause(modelMs);
    await runs.finish(worker, claim.run.id, { ...claim.lease, state: "succeeded", output: "reply-"+claim.actor.uid });
    return true;
  });
  let next = 0, live = 0, peak = 0;
  const statuses: Record<number, number> = {};
  const delayed = new Map<string, number>();
  let admittedToAuth = 0;
  const requestHeaders = { "content-type": "application/json", "idempotency-key": "load-message-001" };
  const payload = { content: "synthetic load test" };
  // Inject the full burst through Fastify in one turn. This bypasses the
  // client socket pool; downstream HTTP, SQL and broker traffic stay real.
  async function injectBurst() {
    const sent = await Promise.all(sessions.map(async row => {
      const start = performance.now();
      started.set(row.id, start);
      const res = await api.inject({
        method: "POST", url: "/api/v1/sessions/"+row.id+"/messages",
        headers: { authorization: "Bearer "+row.owner_uid, ...requestHeaders }, payload,
      });
      statuses[res.statusCode] = (statuses[res.statusCode] ?? 0) + 1;
      if (res.statusCode === 202) {
        accepted.push(performance.now()-start);
        return row;
      }
      const delay = Number(res.headers["retry-after"]);
      if (![429,503].includes(res.statusCode) || !Number.isInteger(delay) || delay < 1 || delay > 30)
        fail(new Error("Unhandled status "+res.statusCode));
      else delayed.set(row.id, performance.now()+delay*1000);
    }));
    admittedToAuth = authenticated;
    sampling = false;
    const initial = sent.filter(row => row !== undefined);
    return recover ? [...initial, ...sessions.filter(s => delayed.has(s.id))] : initial;
  }
  async function dialogue({ id, owner_uid: uid }: typeof sessions[number]) {
    if (delayed.has(id)) await pause(Math.max(0, delayed.get(id)! - performance.now()));
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(55000)]);
    const headers = { authorization: "Bearer "+uid };
    const session = url+"/api/v1/sessions/"+id;
    const grant = await fetch(session+"/subscription", { method: "POST", headers, signal });
    if (!grant.ok) throw new Error("subscription "+grant.status);
    const { token } = await grant.json() as {token:string};
    const stream = await fetch(nodes[previewShard(id)%2]!.url+"/events/v1/sessions/"+id, { signal,
      headers: { ...headers, "x-session-capability": token, "x-dsh-live": burst ? "0" : "1" } });
    if (!stream.ok || !stream.body) { await stream.body?.cancel(); throw new Error("stream "+stream.status); }
    peak = Math.max(peak, ++live);
    try {
      const start = started.get(id) ?? performance.now();
      if (!burst || delayed.has(id)) {
        started.set(id, start);
        const send = await fetch(session+"/messages", { method: "POST", signal,
          headers: { ...headers, ...requestHeaders }, body: JSON.stringify(payload) });
        await send.arrayBuffer();
        if (send.status !== 202) throw new Error("send "+send.status);
        accepted.push(performance.now()-start);
      }
      let buffer = "", seen = false, output = false;
      const decoder = new TextDecoder();
      for await (const chunk of stream.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop()!;
        for (const frame of frames) {
          const data = frame.split("\n").find(line => line.startsWith("data: "));
          if (!data) continue;
          const event = JSON.parse(data.slice(6));
          if (event.sessionId !== id || event.ownerUid !== uid) throw new Error("Wrong scope");
          if (!seen) { first.push(performance.now()-start); seen = true; }
          if (event.eventType === "run.output.snapshot.v1") {
            assert.equal(event.payload.text, "reply-"+uid);
            text.push(performance.now()-start); output = true;
          }
          if (event.eventType === "run.completed.v1") {
            assert.ok(output);
            completed.push(performance.now()-start);
            if (completed.length % 1000 === 0) console.log("Completed", completed.length, "elapsed ms", Math.round(performance.now()-begin));
            return;
          }
        }
      }
      throw new Error("Premature SSE close");
    } finally { live--; abort.abort(); }
  }
  const begin = performance.now();
  let expected = users;
  try {
    const target = burst ? await injectBurst() : sessions;
    expected = target.length;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < target.length && !errors.length) await dialogue(target[next++]!).catch(fail);
    }));
  } finally {
    stopped = true;
    await consumer.close();
    await Promise.all(jobs);
  }
  const elapsed = performance.now()-begin;
  const { durable, distinct_users, successful, pending } = (await pool.query(
    "SELECT count(*)::int AS durable,count(DISTINCT owner_uid)::int AS distinct_users, " +
    "(SELECT count(*)::int FROM run_control.runs WHERE state='succeeded') AS successful, " +
    "(SELECT count(*)::int FROM run_control.outbox WHERE published_at IS NULL) AS pending " +
    "FROM chat.conversation_messages WHERE role='assistant' AND content='reply-'||owner_uid")).rows[0];
  console.log(JSON.stringify({ users, burst, recover, apiCapacity, admittedToAuth, statuses, chatStatuses, transport, concurrency, peak, modelMs, elapsedMs: Math.round(elapsed), queries, distinct_users, successful, pending,
    completedPerSecond: +(completed.length*1000/elapsed).toFixed(2), durable, errors: errors.length, samples: errors.slice(0,3),
    latencyMs: { accepted: summary(accepted), firstEvent: summary(first), submitToClaim: summary(claimed),
      firstOutput: summary(text), completed: summary(completed) } }));
  assert.equal(errors.length, 0);
  assert.ok(expected > 0);
  for (const values of [accepted, first, claimed, text, completed]) assert.equal(values.length, expected);
  assert.equal(durable, expected);
  assert.equal(distinct_users, expected);
  assert.equal(successful, expected);
  assert.equal(pending, 0);
});
