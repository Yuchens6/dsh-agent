import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { chatClient } from "../dsh-agent-api/src/chat-client.js";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { createChatApp } from "../dsh-agent-chat/src/app.js";
import { executionVerifier, serviceVerifier } from "../dsh-agent-chat/src/auth.js";
import { upgradeResolver } from "../dsh-agent-chat/src/binding-client.js";
import { CatalogRepository } from "../dsh-agent-catalog/src/repository.js";
import { createCatalogApp } from "../dsh-agent-catalog/src/app.js";
import { serviceVerifier as catalogVerifier } from "../dsh-agent-catalog/src/auth.js";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { createRunControlApp } from "../dsh-agent-run-control/src/app.js";
import { authenticators } from "../dsh-agent-run-control/src/auth.js";
import { executionClient } from "../dsh-agent-run-control/src/execution-client.js";
import { serviceDatabase, definition, serviceSecrets } from "./workspace-catalog-helpers.js";
import { alice, bob, otherTenant, testBinding, secret } from "./helpers.js";

test("HTTP 会话升级与延迟执行", async t => {
  const local = await serviceDatabase("chat"), downstream = await serviceDatabase("catalog", "run_control");
  const chatSecret = "test-run-control-chat-key-32-bytes", catalogSecret = "test-run-control-catalog-key-32-bytes";
  const auth = authenticators(secret, "test-runtime-run-control-key-32-bytes", undefined, chatSecret);
  const catalog = new CatalogRepository(downstream.db), runs = new RunRepository(downstream.db);
  const ready = async () => {}, listen = { host: "127.0.0.1", port: 0 };
  const control = createRunControlApp({ repository: runs, ready, authenticateChat: auth.chat,
    authenticateWorker: auth.worker, authenticateApi: auth.api });
  const keys = { api: serviceSecrets.apiCatalog, chat: serviceSecrets.chatCatalog, runControl: catalogSecret };
  const registry = createCatalogApp({ repository: catalog, ready, authenticate: catalogVerifier(keys),
    authenticateSkillExecution: catalogVerifier(keys, ["dsh-agent-run-control"]) });
  const runControlUrl = await control.listen(listen), catalogUrl = await registry.listen(listen);
  const upgrades = upgradeResolver({ catalogUrl, catalogSecret: serviceSecrets.chatCatalog, runControlUrl, runControlSecret: chatSecret });
  const repo = new ChatRepository(local.db, testBinding, undefined, undefined, { upgrades });
  const chat = createChatApp({ repository: repo, authenticate: serviceVerifier(secret), authenticateExecution: executionVerifier(chatSecret),
    ready, signCapability: async () => ({}) });
  const chatUrl = await chat.listen(listen);
  const execution = executionClient({ chatUrl, chatSecret, catalogUrl, catalogSecret });
  const api = createApiApp({ authenticate: async () => alice, chat: chatClient(chatUrl, secret) });
  t.after(async () => {
    await Promise.all([api.close(), chat.close(), control.close(), registry.close()]);
    await Promise.all([local.pg.close(), downstream.pg.close()]);
  });
  const publish = (version: number, changes = {}) => catalog.publish({ ...definition, version, ...changes }, alice.tenantId, true);
  const create = async () => (await repo.create(alice, "文档", randomUUID(), "trace")).id;
  const get = async (id: string) => {
    const r = await api.inject({ url: "/api/v1/sessions/" + id + "/upgrade" });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const post = (id: string, key: string, versionChoice?: object) => api.inject({
    method: "POST", url: "/api/v1/sessions/" + id + "/messages", headers: { "idempotency-key": key },
    payload: { content: "继续", versionChoice },
  });
  const version = async (id: string) => (await repo.get(alice, id)).agentDefinitionVersion;
  const count = async (id: string) => (await repo.history(alice, id, 100)).items.length;
  const current = await publish(1);
  await catalog.publish({ ...current, version: 10 }, otherTenant.tenantId, false);
  await catalog.publish({ ...current, id: "other-agent", version: 20 }, alice.tenantId, false);

  await t.test("已受理、已投递未消费、排队、运行、投影途中均不升级；旧输入与重试固定，结束后自动升级", async () => {
    const { session, message } = await repo.start(alice, { title: "初始", content: "开始" }, randomUUID(), "trace");
    const id = session.id;
    assert.equal((await get(id)).targetVersion, 1);
    await publish(2, { compatibleFrom: [1], systemPrompt: "新的说明" });
    assert.equal((await get(id)).idle, false);
    let command: unknown;
    await repo.publishBatch(async (subject, event) => { if (subject.startsWith("agent.commands.")) command = event; });
    assert.ok(command);
    assert.equal((await get(id)).idle, false);
    const queued = await runs.accept(command);
    assert.equal((await get(id)).idle, false);
    const claim = (await runs.claim("worker"))!;
    assert.equal(claim.run.id, queued.id);
    const plan = await get(id);
    assert.equal(plan.idle, false);
    assert.equal((await post(id, randomUUID(), { ...plan, idle: true, action: "upgrade" })).statusCode, 409);
    await publish(3, { compatibleFrom: [1], name: "文档助手3" });
    const input = await runs.input("worker", queued.id, claim.lease, execution.resolve, undefined, "native");
    assert.equal(input.definition.version, 1);
    const retry = await runs.input("worker", queued.id, claim.lease, execution.resolve);
    assert.equal(retry.definition.version, 1);
    await runs.finish("worker", queued.id, { ...claim.lease, state: "succeeded", output: "旧回答" });
    assert.equal((await get(id)).idle, false);
    assert.equal(await runs.projectBatch(execution.project), "projected");
    assert.equal((await get(id)).idle, true);
    const key = randomUUID();
    const [one, two] = await Promise.all([post(id, key), post(id, key)]);
    assert.equal(one.statusCode, 202, one.body);
    assert.equal(one.json().id, two.json().id);
    assert.equal(await version(id), 3);
    assert.equal((await repo.get(alice, id)).revision, 2);
    assert.equal((await runs.accept(command)).id, queued.id);
    for (const mode of ["full", "native"] as const) {
      assert.equal((await repo.executionContext(alice, id, message.id, mode)).binding.agentDefinitionVersion, 1);
      assert.equal((await execution.resolve(alice, queued, mode)).definition.version, 1);
    }
    const full = await repo.executionContext(alice, id, one.json().id);
    assert.equal(full.binding.agentDefinitionVersion, 3);
    assert.deepEqual(full.messages.map(m => m.content), ["开始", "旧回答", "继续"]);
  });

  await t.test("已取消的运行须释放租约，旧写入者的空版本在升级前补齐", async () => {
    const id = await create();
    // Simulate a v9 writer during the rolling migration.
    const started = await new ChatRepository(local.db, testBinding).send(alice, id, "旧任务", randomUUID(), "trace");
    await local.db.query("UPDATE chat.conversation_messages SET agent_definition_version=NULL WHERE id=$1", [started.id]);
    const run = await runs.accept({ eventId: randomUUID(), eventType: "conversation.message.accepted.v1", producer: "dsh-agent-chat",
      tenantId: alice.tenantId, ownerUid: alice.uid, sessionId: id, subjectId: started.id, payload: { messageId: started.id },
      occurredAt: new Date().toISOString(), traceId: "test" });
    const claim = (await runs.claim("worker"))!;
    await runs.cancel(alice, run.id);
    assert.equal((await get(id)).idle, false);
    await runs.release("worker", run.id, claim.lease);
    assert.equal((await get(id)).idle, true);
    const choice = { ...await get(id), action: "upgrade" };
    const response = await post(id, randomUUID(), choice);
    assert.equal(response.statusCode, 202, response.body);
    assert.equal(await version(id), 3);
    assert.equal((await repo.executionContext(alice, id, started.id)).binding.agentDefinitionVersion, 1);
  });

  await t.test("未声明或改变工具均需确认；取消无写入，旧客户端和本轮保留均不升级", async () => {
    await publish(4);
    const id = await create();
    const plan = await get(id);
    assert.equal(plan.compatible, false);
    assert.equal(await count(id), 0);
    assert.equal((await post(id, randomUUID())).statusCode, 202);
    assert.equal(await version(id), 1);
    const keep = await create();
    assert.equal((await post(keep, randomUUID(), { ...await get(keep), action: "keep" })).statusCode, 202);
    assert.equal(await version(keep), 1);
    await publish(5, { tools: [], compatibleFrom: [1] });
    assert.equal((await get(id)).compatible, false);
    assert.equal((await get(id)).idle, false);
  });

  await t.test("确认限定会话和目标，发布冲突与并发确认不产生第二条消息", async () => {
    const id = await create(), second = await create();
    const stale = { ...await get(id), action: "upgrade" };
    assert.equal((await post(second, randomUUID(), stale)).statusCode, 409);
    await publish(6);
    assert.equal((await post(id, randomUUID(), stale)).statusCode, 409);
    assert.equal(await count(id), 0);
    const choice = { ...await get(id), action: "upgrade" }, keys = [randomUUID(), randomUUID()];
    const results = await Promise.all(keys.map(key => post(id, key, choice)));
    assert.deepEqual(results.map(r => r.statusCode).sort(), [202, 409]);
    const success = results.findIndex(r => r.statusCode === 202);
    assert.equal((await post(id, keys[success]!, choice)).json().id, results[success]!.json().id);
    assert.equal((await post(id, keys[success]!, { ...choice, action: "keep" })).statusCode, 409);
    assert.equal(await version(id), 6);
    assert.equal(await count(id), 1);
    assert.equal(await count(second), 0);
  });

  await t.test("提交中再发布、撤权、身份变化和事务失败都不会留下半次升级", async () => {
    const id = await create(), initial = await get(id);
    const choice = { ...initial, action: "upgrade" as const };
    const racing = new ChatRepository(local.db, testBinding, undefined, undefined, { upgrades: {
      ...upgrades, async candidate(actor, ref) {
        const observed = await upgrades.candidate(actor, ref);
        if (observed.targetVersion === 6) await publish(7);
        return observed;
      },
    } });
    await assert.rejects(racing.send(alice, id, "问题", randomUUID(), "trace", undefined, choice), /VERSION_CONFLICT/);
    const latest = { ...await get(id), action: "upgrade" as const };
    await assert.rejects(repo.send(alice, id, "问题", randomUUID(), "trace", [randomUUID()], latest));
    assert.equal(await version(id), 1);
    for (const foreign of [bob, otherTenant]) await assert.rejects(repo.upgrade(foreign, id), /NOT_FOUND/);
    await catalog.revoke(alice.tenantId, definition.id, 7);
    assert.equal((await post(id, randomUUID(), latest)).statusCode, 409);
    await catalog.revoke(alice.tenantId, definition.id, 1);
    assert.equal((await post(id, randomUUID(), choice)).statusCode, 404);
    assert.equal(await count(id), 0);
    assert.equal(await version(id), 1);
  });
});
