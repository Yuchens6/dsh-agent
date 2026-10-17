import test from "node:test";
import assert from "node:assert/strict";
import { StartConversation, StartedConversation } from "@dsh-agent/contracts";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { createChatApp } from "../dsh-agent-chat/src/app.js";
import { serviceVerifier, capabilitySigner } from "../dsh-agent-chat/src/auth.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { chatClient } from "../dsh-agent-api/src/chat-client.js";
import { identityVerifier } from "../dsh-agent-api/src/auth.js";
import { database, testBinding, alice, bob, otherTenant, secret, capabilitySecret, identity } from "./helpers.js";
import type { Database } from "../dsh-agent-chat/src/database.js";

const payload = { title: "首条消息", content: "你好", definition: { id: "document-agent", version: 1 } };
async function counts(db: Database) {
  const names = ["conversations", "conversation_messages", "conversation_outbox", "audit_outbox", "message_admission"];
  return Promise.all(names.map(async name => Number((await db.query("SELECT count(*) AS count FROM chat." + name)).rows[0]!.count)));
}
test("首次对话：会话/消息/审计/任务原子提交，绑定版本，重试与并发只创建一份", async t => {
  const { pg, db } = await database(); t.after(() => pg.close()); let provisions = 0;
  const repo = new ChatRepository(db, async (_actor, selection) => { provisions++; assert.deepEqual(selection, payload.definition); return testBinding(); });
  const results = await Promise.all(Array.from({ length: 5 }, () => repo.start(alice, payload, "atomic-start-001", "test")));
  assert.equal(new Set(results.map(r => r.session.id)).size, 1);
  assert.equal(new Set(results.map(r => r.message.id)).size, 1);
  assert.deepEqual(await counts(db), [1, 1, 3, 2, 1]);
  const result = StartedConversation.parse(results[0]);
  assert.equal(result.session.agentDefinitionVersion, 1);
  assert.equal(result.message.sessionId, result.session.id);
  assert.equal(result.message.role, "user"); assert.equal(result.message.content, payload.content);
  assert.equal(Number((await db.query("SELECT used FROM chat.message_admission")).rows[0]!.used), 1);
  const offline = new ChatRepository(db, async () => { throw new Error("must not provision a committed retry"); });
  assert.deepEqual(await offline.start(alice, payload, "atomic-start-001", "retry"), result);
  await repo.update(alice, result.session.id, { expectedRevision: 1, archived: true });
  assert.equal((await offline.start(alice, payload, "atomic-start-001", "retry")).message.id, result.message.id);
  for (const changed of [{ content: "different" }, { title: "different" }, { definition: { ...payload.definition, version: 2 } }])
    await assert.rejects(repo.start(alice, { ...payload, ...changed }, "atomic-start-001", "test"), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(repo.create(alice, payload.title, "atomic-start-001", "test", payload.definition), /IDEMPOTENCY_CONFLICT/);
  assert.ok(provisions >= 1);
});

test("首次对话：跨用户和租户隔离，旧创建接口幂等键不能冒充首条消息", async t => {
  const { pg, db } = await database(); t.after(() => pg.close()); const repo = new ChatRepository(db, testBinding);
  const a = await repo.start(alice, payload, "shared-start-key", "test");
  for (const actor of [bob, otherTenant]) {
    await assert.rejects(repo.get(actor, a.session.id), /NOT_FOUND/);
    await assert.rejects(repo.history(actor, a.session.id, 20), /NOT_FOUND/);
    const own = await repo.start(actor, payload, "shared-start-key", "test");
    assert.notEqual(own.session.id, a.session.id); assert.equal((await repo.list(actor, 20)).items.length, 1);
  }
  await repo.create(alice, payload.title, "legacy-start-key", "test", payload.definition);
  await assert.rejects(repo.start(alice, payload, "legacy-start-key", "test"), /IDEMPOTENCY_CONFLICT/);
});

test("首次对话：消息、审计、公开事件或运行请求写入失败全部回滚，不留下空会话", async t => {
  const { pg, db } = await database(); t.after(() => pg.close());
  for (const kind of ["message", "audit", "event", "command"]) {
    const broken: Database = { query: db.query, transaction: work => db.transaction(tx => work({ query: (sql, values) => {
      if (kind === "message" && sql.startsWith("INSERT INTO chat.conversation_messages") ||
          kind === "audit" && sql.startsWith("INSERT INTO chat.audit_outbox") ||
          kind === "event" && sql.startsWith("INSERT INTO chat.conversation_outbox") ||
          kind === "command" && values?.[2] === "agent.commands.run.requested.v1") throw new Error("injected " + kind);
      return tx.query(sql, values);
    } })) };
    await assert.rejects(new ChatRepository(broken, testBinding).start(alice, payload, "rollback-start-001", "test"), /injected/);
    assert.deepEqual(await counts(db), [0, 0, 0, 0, 0]);
  }
  const result = await new ChatRepository(db, testBinding).start(alice, payload, "rollback-start-001", "test");
  assert.ok(result.message.id); assert.deepEqual(await counts(db), [1, 1, 3, 2, 1]);
});

test("首次对话：限流、队列背压、无效正文和定义未授权不产生空会话", async t => {
  const { pg, db } = await database(); t.after(() => pg.close());
  const limited = new ChatRepository(db, testBinding, { messagesPerMinute: 1, pendingPerUser: 100, pendingPerSession: 10 });
  await limited.start(alice, payload, "limited-start-001", "test"); const before = await counts(db);
  await assert.rejects(limited.start(alice, payload, "limited-start-002", "test"), /QUOTA_EXCEEDED/);
  assert.deepEqual(await counts(db), before);
  const blocked = new ChatRepository(db, testBinding, { messagesPerMinute: 100, pendingPerUser: 1, pendingPerSession: 1 });
  await assert.rejects(blocked.start(alice, payload, "blocked-start-001", "test"), /QUOTA_EXCEEDED/);
  assert.deepEqual(await counts(db), before);
  const denied = new ChatRepository(db, async () => { throw new Error("NOT_FOUND"); });
  await assert.rejects(denied.start(alice, payload, "denied-start-001", "test"), /NOT_FOUND/);
  for (const content of [" ", "a".repeat(4194305)]) await assert.rejects(limited.start(alice, { ...payload, content }, "invalid-start-001", "test"));
  assert.deepEqual(await counts(db), before);
});

test("首次对话 HTTP：API→服务认证→Chat，202、身份隔离、幂等与输入校验", async t => {
  const { pg, db } = await database(); t.after(() => pg.close()); const iam = await identity();
  const repo = new ChatRepository(db, testBinding);
  const chat = createChatApp({ repository: repo, authenticate: serviceVerifier(secret), signCapability: capabilitySigner(capabilitySecret), ready: async () => {} });
  const url = await chat.listen({ host: "127.0.0.1", port: 0 }); t.after(() => chat.close());
  const api = createApiApp({ authenticate: identityVerifier(iam.issuer, "agent-platform", iam.key), chat: chatClient(url, secret) }); t.after(() => api.close());
  const headers = { authorization: "Bearer " + await iam.token(), "idempotency-key": "http-start-001" };
  const response = await api.inject({ method: "POST", url: "/api/v1/sessions/start", headers, payload });
  assert.equal(response.statusCode, 202); const result = StartedConversation.parse(response.json());
  const replay = await api.inject({ method: "POST", url: "/api/v1/sessions/start", headers, payload });
  assert.deepEqual(replay.json(), result);
  assert.equal((await api.inject({ method: "POST", url: "/api/v1/sessions/start", headers, payload: { ...payload, content: "changed" } })).statusCode, 409);
  for (const extra of [{ actor: bob }, { workspaceId: result.session.workspaceId }, { content: " " }])
    assert.equal((await api.inject({ method: "POST", url: "/api/v1/sessions/start", headers, payload: { ...payload, ...extra } })).statusCode, 400);
  assert.equal((await api.inject({ method: "POST", url: "/api/v1/sessions/start", payload })).statusCode, 401);
  assert.equal((await chat.inject({ method: "POST", url: "/internal/v1/sessions/start", payload })).statusCode, 401);
  assert.deepEqual(await counts(db), [1, 1, 3, 2, 1]);
  assert.ok(StartConversation.safeParse(payload).success);
});
