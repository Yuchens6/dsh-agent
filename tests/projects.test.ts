import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AgentDefinition, StartConversation, UpdateSession, type WorkspaceAuthorization } from "@dsh-agent/contracts";
import { WorkspaceRepository } from "../dsh-agent-workspace/src/repository.js";
import { createWorkspaceApp } from "../dsh-agent-workspace/src/app.js";
import { WorkspaceError } from "../dsh-agent-workspace/src/errors.js";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { createChatApp } from "../dsh-agent-chat/src/app.js";
import { bindingResolver, projectWorkspaceResolver } from "../dsh-agent-chat/src/binding-client.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { chatClient } from "../dsh-agent-api/src/chat-client.js";
import { capabilitySigner, serviceVerifier } from "../dsh-agent-chat/src/auth.js";
import { serviceVerifier as workspaceVerifier } from "../dsh-agent-workspace/src/auth.js";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { serviceDatabase, MemoryBlobs, definition, serviceSecrets } from "./workspace-catalog-helpers.js";
import { alice, bob, otherTenant, secret, capabilitySecret } from "./helpers.js";
import Fastify from "fastify";

async function fixture() {
  const store = await serviceDatabase("workspace", "chat", "run_control"), workspace = new WorkspaceRepository(store.db, new MemoryBlobs());
  const chat = new ChatRepository(store.db, async (actor, selection, workspaceId) => ({ workspaceId: workspaceId ?? (await workspace.ensure(actor)).id,
    agentDefinitionId: selection?.id ?? definition.id, agentDefinitionVersion: selection?.version ?? 1 }), undefined, (actor, id) => workspace.ensure(actor, id));
  return { ...store, workspace, chat };
}
const start = (projectId?: string) => ({ title: "项目对话", content: "合成提问，不调用模型", ...(projectId ? { projectId } : {}) });

test("项目：创建不创建会话，同键重放不重复分配，重命名保留说明和工作区", async t => {
  const f = await fixture(); t.after(() => f.pg.close());
  const p = await f.chat.projects.create(alice, { name: "项目A", description: "保持说明" }, "project-create-a");
  assert.equal(Number((await f.db.query("SELECT count(*) AS n FROM chat.conversations")).rows[0]!.n), 0);
  assert.equal((await f.chat.projects.create(alice, { name: "项目A", description: "保持说明" }, "project-create-a")).id, p.id);
  assert.equal(Number((await f.db.query("SELECT count(*) AS n FROM workspace.workspaces")).rows[0]!.n), 1);
  await assert.rejects(f.chat.projects.create(alice, { name: "不同内容" }, "project-create-a"), /IDEMPOTENCY_CONFLICT/);
  const renamed = await f.chat.projects.update(alice, p.id, { name: "新名称", expectedRevision: 1 });
  assert.equal(renamed.description, "保持说明"); assert.equal(renamed.workspaceId, p.workspaceId); assert.equal(renamed.revision, 2);
  await assert.rejects(f.chat.projects.update(alice, p.id, { name: "旧版覆盖", expectedRevision: 1 }), /VERSION_CONFLICT/);
  for (const actor of [bob, otherTenant]) {
    await assert.rejects(f.chat.projects.get(actor, p.id), /NOT_FOUND/);
    await assert.rejects(f.chat.projects.update(actor, p.id, { name: "越权", expectedRevision: 2 }), /NOT_FOUND/);
    assert.equal((await f.chat.projects.list(actor, 20)).items.length, 0);
    await assert.rejects(f.workspace.read(actor, p.workspaceId, "shared.txt"), /NOT_FOUND/);
  }
  const b = await f.chat.projects.create(bob, { name: "项目A" }, "project-create-a"); assert.notEqual(b.id, p.id); assert.notEqual(b.workspaceId, p.workspaceId);
});
test("项目会话：同项目共享文件，不同项目／旧个人空间隔离，历史不串联", async t => {
  const f = await fixture(); t.after(() => f.pg.close());
  const a = await f.chat.projects.create(alice, { name: "A" }, "project-create-a"), b = await f.chat.projects.create(alice, { name: "B" }, "project-create-b");
  const a1 = await f.chat.start(alice, start(a.id), "project-a-chat-1", "test"), a2 = await f.chat.start(alice, { ...start(a.id), content: "第二个对话" }, "project-a-chat-2", "test");
  const b1 = await f.chat.start(alice, start(b.id), "project-b-chat-1", "test"), legacy = await f.chat.start(alice, start(), "legacy-chat-001", "test");
  assert.equal(a1.session.workspaceId, a2.session.workspaceId); assert.equal(a1.session.workspaceId, a.workspaceId);
  assert.notEqual(b1.session.workspaceId, a.workspaceId); assert.notEqual(legacy.session.workspaceId, a.workspaceId);
  assert.equal(legacy.session.projectId, undefined);
  const context1 = await f.chat.executionContext(alice, a1.session.id, a1.message.id), context2 = await f.chat.executionContext(alice, a2.session.id, a2.message.id);
  await f.workspace.write(alice, context1.binding.workspaceId, { path: "shared/result.json", content: '{"shared":true}', expectedVersion: null });
  assert.equal((await f.workspace.read(alice, context2.binding.workspaceId, "shared/result.json")).content, '{"shared":true}');
  await assert.rejects(f.workspace.read(alice, b.workspaceId, "shared/result.json"), /NOT_FOUND/);
  await assert.rejects(f.workspace.read(alice, legacy.session.workspaceId!, "shared/result.json"), /NOT_FOUND/);
  assert.deepEqual(context2.messages.map(row => row.content), ["第二个对话"]);
  assert.equal((await f.chat.list(alice, 20, undefined, a.id)).items.length, 2);
  assert.equal((await f.chat.list(alice, 20)).items.length, 4);
  for (const actor of [bob, otherTenant]) await assert.rejects(f.chat.start(actor, start(a.id), "foreign-project-start", "test"), /NOT_FOUND/);
  await assert.rejects(f.chat.start(alice, start(b.id), "project-a-chat-1", "test"), /IDEMPOTENCY_CONFLICT/);
  assert.equal(UpdateSession.safeParse({ expectedRevision: 1, projectId: b.id }).success, false);
  assert.equal(StartConversation.safeParse({ ...start(a.id), workspaceId: b.workspaceId }).success, false);
  await assert.rejects(f.db.query("UPDATE chat.conversations SET workspace_id=$2 WHERE id=$1", [a1.session.id, b.workspaceId]));
});
test("项目文件：并发覆盖必须匹配版本，不能静默丢失另一对话写入", async t => {
  const f = await fixture(); t.after(() => f.pg.close()); const p = await f.chat.projects.create(alice, { name: "共享" }, "project-create-1");
  const original = await f.workspace.write(alice, p.workspaceId, { path: "result.txt", content: "v1", expectedVersion: null });
  const outcomes = await Promise.allSettled(["a", "b"].map(content => f.workspace.write(alice, p.workspaceId, { path: "result.txt", content, expectedVersion: original.version })));
  assert.equal(outcomes.filter(row => row.status === "fulfilled").length, 1);
  const rejected = outcomes.find(row => row.status === "rejected") as PromiseRejectedResult;
  assert.match(rejected.reason.message, /VERSION_CONFLICT/);
});
test("项目容量：达到上限后不再分配新工作区，失败不产生会话", async t => {
  const f = await fixture(); t.after(() => f.pg.close());
  await f.db.query("INSERT INTO chat.projects(id,tenant_id,owner_uid,name,description,workspace_id,idempotency_key,request_hash) SELECT gen_random_uuid(),$1,$2,'synthetic','',gen_random_uuid(),'key-'||n,'hash' FROM generate_series(1,100) n", [alice.tenantId, alice.uid]);
  await assert.rejects(f.chat.projects.create(alice, { name: "超额" }, "over-limit-key"), /QUOTA_EXCEEDED/);
  assert.equal(Number((await f.db.query("SELECT count(*) AS n FROM workspace.workspaces")).rows[0]!.n), 0);
});
test("项目 HTTP：API→Chat→Workspace独立凭据，合法绑定及跨用户拒绝", async t => {
  const f = await fixture(); t.after(() => f.pg.close());
  const workspaceApp = createWorkspaceApp({ repository: f.workspace, authenticate: workspaceVerifier({ api: serviceSecrets.apiWorkspace, chat: serviceSecrets.chatWorkspace }), ready: async () => {} });
  t.after(() => workspaceApp.close()); const workspaceUrl = await workspaceApp.listen({ host: "127.0.0.1", port: 0 });
  const catalog = Fastify(); t.after(() => catalog.close()); catalog.get("/internal/v1/definitions/default", async () => AgentDefinition.parse(definition));
  const catalogUrl = await catalog.listen({ host: "127.0.0.1", port: 0 });
  const repo = new ChatRepository(f.db, bindingResolver({ workspaceUrl, workspaceSecret: serviceSecrets.chatWorkspace, catalogUrl, catalogSecret: serviceSecrets.chatCatalog }), undefined, projectWorkspaceResolver(workspaceUrl, serviceSecrets.chatWorkspace));
  const chatApp = createChatApp({ repository: repo, authenticate: serviceVerifier(secret), signCapability: capabilitySigner(capabilitySecret), ready: async () => {} });
  t.after(() => chatApp.close()); const chatUrl = await chatApp.listen({ host: "127.0.0.1", port: 0 });
  const api = createApiApp({ authenticate: async header => header === "Bearer bob" ? bob : alice, chat: chatClient(chatUrl, secret) }); t.after(() => api.close());
  const create = await api.inject({ method: "POST", url: "/api/v1/projects", headers: { "idempotency-key": "project-http-01" }, payload: { name: "HTTP项目" } });
  assert.equal(create.statusCode, 201, create.body); const project = create.json();
  const response = await api.inject({ method: "POST", url: "/api/v1/sessions/start", headers: { "idempotency-key": "project-http-chat-01" }, payload: start(project.id) });
  assert.equal(response.statusCode, 202, response.body); assert.equal(response.json().session.workspaceId, project.workspaceId);
  assert.equal((await api.inject(`/api/v1/sessions?projectId=${project.id}`)).json().items.length, 1);
  assert.equal((await api.inject({ url: `/api/v1/projects/${project.id}`, headers: { authorization: "Bearer bob" } })).statusCode, 404);
  assert.equal((await api.inject({ url: `/api/v1/sessions?projectId=${project.id}`, headers: { authorization: "Bearer bob" } })).statusCode, 404);
});
test("项目运行：能力只绑定该运行的项目工作区，同用户其他项目不可由工具指定", async t => {
  const f = await fixture(); t.after(() => f.pg.close());
  const runDb = await serviceDatabase("run_control"); t.after(() => runDb.pg.close());
  const a = await f.chat.projects.create(alice, { name: "运行A" }, "project-run-a"), b = await f.chat.projects.create(alice, { name: "运行B" }, "project-run-b");
  const first = await f.chat.start(alice, start(a.id), "project-run-chat", "test");
  const runs = new RunRepository(runDb.db);
  const run = await runs.accept({ eventId: randomUUID(), eventType: "conversation.message.accepted.v1", producer: "dsh-agent-chat", tenantId: alice.tenantId, ownerUid: alice.uid,
    sessionId: first.session.id, subjectId: first.message.id, payload: { messageId: first.message.id }, occurredAt: new Date().toISOString(), traceId: "test" });
  const claim = (await runs.claim("project-worker"))!;
  await runs.input("project-worker", run.id, claim.lease, async () => ({ runId: run.id, capturedAt: new Date().toISOString(), definition: AgentDefinition.parse(definition), context: await f.chat.executionContext(alice, first.session.id, first.message.id) }));
  const reference = { runId: run.id, workerId: "project-worker", ...claim.lease };
  const authorize = async (_header: string | undefined, tool: WorkspaceAuthorization["tool"]) => {
    try { return await runs.authorizeWorkspace({ ...reference, tool }); }
    catch { throw new WorkspaceError(409, "LEASE_LOST"); }
  };
  const app = createWorkspaceApp({ repository: f.workspace, authenticate: async () => ({ actor: alice, service: "dsh-agent-api" }), authorizeExecution: authorize, ready: async () => {} }); t.after(() => app.close());
  const write = await app.inject({ method: "POST", url: "/execution/v1/tools", payload: { tool: "workspace.write", arguments: { path: "result.txt", content: "project-A", expectedVersion: null } } });
  assert.equal(write.statusCode, 200, write.body); assert.equal((await f.workspace.read(alice, a.workspaceId, "result.txt")).content, "project-A");
  await assert.rejects(f.workspace.read(alice, b.workspaceId, "result.txt"), /NOT_FOUND/);
  assert.equal((await app.inject({ method: "POST", url: "/execution/v1/tools", payload: { tool: "workspace.read", arguments: { path: "result.txt", workspaceId: b.workspaceId } } })).statusCode, 400);
  await runs.cancel(alice, run.id);
  assert.equal((await app.inject({ method: "POST", url: "/execution/v1/tools", payload: { tool: "workspace.read", arguments: { path: "result.txt" } } })).statusCode, 409);
});

test("青禾备课任务固定到项目会话，历史恢复和原生模式保持相同边界",async t=>{
  const f=await fixture();t.after(()=>f.pg.close());
  const p=await f.chat.projects.create(alice,{name:"单元",description:""},"teaching-create-project");
  const taskId=randomUUID();
  const first=await f.chat.start(alice,{...start(p.id),taskId},"teaching-start-test","test");
  for(const mode of ["full","native"] as const)
    assert.equal((await f.chat.executionContext(alice,first.session.id,first.message.id,mode)).taskId,taskId);
  await assert.rejects(f.chat.start(alice,{...start(p.id),taskId:randomUUID()},"teaching-start-test","test"),/IDEMPOTENCY_CONFLICT/);
  await assert.rejects(f.chat.start(alice,{...start(),taskId},"teaching-no-project","test"),/INVALID_REQUEST/);
});
