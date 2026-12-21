import { setTimeout as pause } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { sessionHash, sessionStore } from "../dsh-agent-web/src/sessions.js";
import { redisCache } from "@dsh-agent/database";
import { isolatedRedis } from "./redis-fixture.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { streamWatch } from "../dsh-agent-web/src/stream-watch.js";
import { database, alice, testBinding } from "./helpers.js";

test("Chat 只确认成功前缀，失败退避期间其他会话可继续发布", async t => {
  const { pg, db } = await database();
  t.after(() => pg.close());
  const repo = new ChatRepository(db, testBinding);
  const first = await repo.start(alice, { title: "one", content: "hello" }, randomUUID(), "trace");
  const second = await repo.create(alice, "another", randomUUID(), "trace");
  const seen: string[] = [];
  await assert.rejects(repo.publishBatch(async (_, e) => {
    seen.push(e.eventId);
    if (seen.length === 2) throw new Error("timeout");
  }), /timeout/);
  assert.equal((await db.query("SELECT event_id FROM chat.conversation_outbox WHERE published_at IS NOT NULL")).rows[0]?.event_id, seen[0]);
  await assert.rejects(repo.publishBatch(async (_, e) => {
    assert.equal(e.eventId, seen[1]);
    throw new Error("timeout");
  }), /timeout/);
  const retry = await db.query("SELECT * FROM chat.conversation_outbox WHERE retry_after IS NOT NULL");
  assert.equal(retry.rows[0]?.event_id, seen[1]);
  await db.query("UPDATE chat.conversation_outbox SET retry_after=now()+interval '1 minute' WHERE event_id=$1", [seen[1]]);
  assert.equal(await repo.publishBatch(async (_,e) => { assert.equal(e.sessionId, second.id); }), 1);
  await db.query("UPDATE chat.conversation_outbox SET retry_after=now() WHERE event_id=$1", [seen[1]]);
  assert.equal(await repo.publishBatch(async (_,e) => { assert.equal(e.sessionId, first.session.id); }), 2);
});

test("Chat 旧发布者失去租约后不能确认接管者的批次", async t => {
  const { pg, db } = await database();
  t.after(() => pg.close());
  const repo = new ChatRepository(db, testBinding);
  await repo.create(alice, "lease", randomUUID(), "trace");
  await assert.rejects(repo.publishBatch(async () => {
    await db.query("UPDATE chat.conversation_outbox SET claim_id=$1,claim_until=now()+interval '1 minute'", [randomUUID()]);
  }), /lease lost/);
  assert.equal(await repo.publishBatch(async () => assert.fail()), 0);
  await db.query("UPDATE chat.conversation_outbox SET claim_until=now()-interval '1 second'");
  assert.equal(await repo.publishBatch(async () => {}), 1);
});

test("SSE 同一登录会话合并检查，撤销和关闭仅中断对应连接", async () => {
  const counts = new Map<string, number>();
  const watcher = streamWatch(async id => {
    counts.set(id, (counts.get(id) ?? 0)+1);
    return true;
  });
  const viewers = Array.from({ length: 100 }, () => new AbortController());
  const other = new AbortController();
  try {
    for (const viewer of viewers) watcher.watch("first", viewer);
    watcher.watch("second", other);
    assert.equal(counts.get("first"), 1);
    assert.equal(counts.get("second"), 1);
    watcher.cancel("first");
    assert.ok(viewers.every(v => v.signal.aborted));
    assert.ok(!other.signal.aborted);
  } finally { await watcher.close(); }
  assert.ok(other.signal.aborted);
});

test("SSE 周期复查不可用时断开登录会话的所有标签页", async () => {
  let healthy = true;
  const watch = streamWatch(async () => {
    if (!healthy) throw new Error("Postgres offline");
    return true;
  }, 75);
  try {
    const tab = new AbortController();
    watch.watch("alice", tab);
    healthy = false;
    for (let i = 0; !tab.signal.aborted && i < 100; i++) await pause(10);
    assert.ok(tab.signal.aborted);
  } finally { await watch.close(); }
});

test("Web Redis 只存密文，其他实例不能用旧快照绕过撤销", { skip: !process.env.REDIS_SERVER_BIN }, async t => {
  const { url, client } = await isolatedRedis(t);
  const { db, pg } = await database();
  t.after(() => pg.close());
  await pg.exec("CREATE SCHEMA web");
  await pg.exec(await readFile(new URL("../dsh-agent-web/migrations/001_sessions.sql", import.meta.url), "utf8"));
  const cache = redisCache(url);
  t.after(() => cache.close());
  const key = "fa".repeat(32), hash = sessionHash(randomUUID());
  const store = sessionStore(db, key, cache);
  await store.create(hash, {
    csrf: "private-csrf", seenAt: Date.now(), expiresAt: Date.now()+60000,
    tokens: { subject: "alice", access: "secret-access", refresh: "secret-refresh",
      accessUntil: Date.now()+60000, refreshUntil: Date.now()+60000 },
  });
  assert.ok((await store.read(hash))?.tokens);
  const redisKey = "dsh:web:session:v1:" + hash;
  for (let i=0; i<50 && !await client.exists(redisKey); i++) await pause(10);
  assert.ok(await client.pTTL(redisKey)>0);
  assert.doesNotMatch((await client.get(redisKey))!, /private-csrf|alice|secret-access|secret-refresh/);
  const replica = sessionStore(db, key, cache);
  assert.equal((await replica.read(hash))?.csrf, "private-csrf");
  await store.locked(hash, async (s,save) => {
    s!.revocation = { retryAt: Date.now(), attempts: 0 };
    await save(s);
  });
  assert.equal(await replica.read(hash), null);
  assert.equal(await sessionStore(db,key,cache).read(hash), null);
});
