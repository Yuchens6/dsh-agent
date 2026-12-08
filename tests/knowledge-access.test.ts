import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { ExecutionInput, PublicEvent, KnowledgeToolResult, type Principal } from "@dsh-agent/contracts";
import { serviceDatabase, definition } from "./workspace-catalog-helpers.js";
import { alice, bob, otherTenant, secret } from "./helpers.js";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { createRunControlApp } from "../dsh-agent-run-control/src/app.js";
import { authenticators } from "../dsh-agent-run-control/src/auth.js";
import { knowledgeCapabilitySigner, knowledgeServiceVerifier } from "../dsh-agent-run-control/src/knowledge-auth.js";
import { sourceRegistry } from "../dsh-agent-knowledge/src/sources.js";
import { KnowledgeError } from "../dsh-agent-knowledge/src/network.js";
import { createKnowledgeApp } from "../dsh-agent-knowledge/src/app.js";
import { knowledgeAuthorizer } from "../dsh-agent-knowledge/src/auth.js";
import { runtimeClient } from "../dsh-agent-runtime-dsh/src/client.js";
import { executeClaim } from "../dsh-agent-runtime-dsh/src/worker.js";
import { processExecutor } from "../dsh-agent-runtime-dsh/src/executor.js";
import { restrictKnowledge } from "../dsh-agent-runtime-dsh/src/knowledge.js";

const capKey = "knowledge-discovery-capability-secret-32";
const serviceKey = "knowledge-discovery-service-secret-32";
const workerKey = "knowledge-discovery-worker-secret-32";
test("知识授权客户端：错误服务凭据保留401，不伪装成可降级的检索暂不可用", async t => {
  const server = Fastify();
  server.post("/authorization/v1/knowledge-sources", async (_req, reply) => reply.code(401).send({ error: { code: "UNAUTHENTICATED" } }));
  server.post("/authorization/v1/knowledge", async (_req, reply) => reply.code(401).send({ error: { code: "UNAUTHENTICATED" } }));
  const url = await server.listen({ host: "127.0.0.1", port: 0 }); t.after(() => server.close());
  const verify = knowledgeAuthorizer({ capabilitySecret: capKey, serviceSecret: serviceKey, runControlUrl: url });
  const cap = await knowledgeCapabilitySigner(capKey)({ runId: randomUUID(), workerId: "worker-a", leaseId: randomUUID(), attempt: 1 }, Math.floor(Date.now() / 1000) + 30);
  for (const request of [() => verify.discover("Bearer " + cap.token), () => verify("Bearer " + cap.token, "handbook")])
    await assert.rejects(request, error => error instanceof KnowledgeError && error.status === 401);
});
function input() {
  const sessionId = randomUUID(), messageId = randomUUID();
  return ExecutionInput.parse({ runId: randomUUID(), capturedAt: new Date().toISOString(),
    definition: { ...definition, tools: ["workspace.list", "knowledge.search"], knowledgeSources: ["handbook", "private-source"],
      workflow: { steps: [{ id: "answer", instructions: "Answer honestly and explain missing evidence.", maxTurns: 3, tools: ["knowledge.search"] }] } },
    context: { sessionId, messageId, binding: { workspaceId: randomUUID(), agentDefinitionId: definition.id, agentDefinitionVersion: definition.version },
      truncated: false, messages: [{ id: messageId, sessionId, role: "user", content: "请根据知识库回答；无权限请说明。", createdAt: new Date().toISOString() }] } });
}

test("知识权限收窄：定义不可变、部分可用、工作流无源时移除工具、禁止扩大来源", () => {
  const data = input(), snapshot = structuredClone(data);
  const partial = restrictKnowledge(data, ["handbook"]);
  assert.deepEqual(partial.definition.knowledgeSources, ["handbook"]);
  assert.ok(partial.definition.tools.includes("knowledge.search"));
  const empty = restrictKnowledge(data, []);
  assert.deepEqual(empty.definition.tools, ["workspace.list"]);
  assert.deepEqual(empty.definition.workflow!.steps[0]!.tools, []);
  assert.equal(empty.definition.knowledgeSources, undefined);
  assert.deepEqual(data, snapshot);
  assert.throws(() => restrictKnowledge(data, ["foreign"]));
  assert.throws(() => restrictKnowledge(data, ["handbook", "handbook"]));
  assert.equal(KnowledgeToolResult.safeParse({ tool: "knowledge.search", result: { error: { code: "KNOWLEDGE_FORBIDDEN", raw: "secret" } } }).success, false);
});

for (const scenario of ["allowed", "denied", "other-tenant", "revoked", "invalid", "unavailable", "workflow-denied", "workflow-revoked"] as const) {
  test(`知识权限端到端：${scenario}（真实 DSH 子进程、在线授权、受限提示和最终状态）`, async t => {
    const { pg, db } = await serviceDatabase("run_control"); t.after(() => pg.close());
    const repository = new RunRepository(db), data = input();
    if (!scenario.startsWith("workflow-")) delete data.definition.workflow;
    const actor: Principal = scenario === "other-tenant" ? otherTenant : scenario.endsWith("denied") ? bob : alice;
    const run = await repository.accept({ eventId: randomUUID(), eventType: "conversation.message.accepted.v1", producer: "dsh-agent-chat",
      tenantId: actor.tenantId, ownerUid: actor.uid, sessionId: data.context.sessionId, subjectId: data.context.messageId,
      payload: { messageId: data.context.messageId }, occurredAt: new Date().toISOString(), traceId: "knowledge-access-test" });
    data.runId = run.id;
    const auth = authenticators(secret, workerKey);
    const control = createRunControlApp({ repository, authenticateApi: auth.api, authenticateWorker: auth.worker,
      ready: async () => {}, resolveInput: async () => data, authenticateKnowledge: knowledgeServiceVerifier(serviceKey), signKnowledgeCapability: knowledgeCapabilitySigner(capKey) });
    const controlUrl = await control.listen({ host: "127.0.0.1", port: 0 }); t.after(() => control.close());
    const sources = sourceRegistry({ sources: [{ id: "handbook", backend: "postgres", corpusId: "handbook", readers: [{ tenantId: alice.tenantId, uid: alice.uid }] }] });
    const resolve = sources.resolve; let revoked = false, retrievals = 0, discoveryCalls = 0, modelCalls = 0;
    sources.resolve = (id, actor) => { if (revoked) throw new KnowledgeError(403, "FORBIDDEN"); return resolve(id, actor); };
    const authorize = knowledgeAuthorizer({ capabilitySecret: capKey, serviceSecret: serviceKey, runControlUrl: controlUrl });
    const knowledge = createKnowledgeApp({ sources, authorize, discover: async header => {
      discoveryCalls++;
      if (scenario === "unavailable") throw new KnowledgeError(503, "DEPENDENCY_UNAVAILABLE");
      return authorize.discover(header);
    }, retrieve: async () => {
      retrievals++;
      if (scenario === "invalid") throw new KnowledgeError(400, "INVALID_REQUEST");
      return { sourceId: "handbook", truncated: false, chunks: [{ citation: "handbook:test", content: "APPROVED_EVIDENCE" }], entities: [], relationships: [] };
    } });
    const knowledgeUrl = await knowledge.listen({ host: "127.0.0.1", port: 0 }); t.after(() => knowledge.close());
    if (scenario !== "unavailable") {
      assert.equal((await knowledge.inject({ method: "POST", url: "/execution/v1/sources", payload: {} })).statusCode, 401);
      assert.equal((await knowledge.inject({ method: "POST", url: "/execution/v1/sources", payload: { actor: alice } })).statusCode, 400);
    }
    const forbidden = scenario.endsWith("denied") || scenario === "other-tenant", disabled = forbidden || scenario === "unavailable";
    const model = Fastify();
    model.post("/v1/messages", async (req, reply) => {
      modelCalls++;
      const body = req.body as { tools?: Array<{ name: string; input_schema: { properties: { sourceId?: { enum: string[] } } } }>; messages: unknown[] };
      const wire = JSON.stringify(body);
      assert.doesNotMatch(wire, /private-source|knowledge-discovery-|Bearer/);
      const tool = body.tools?.find(tool => tool.name === "knowledge_search");
      assert.equal(!!tool, !disabled);
      if (tool) assert.deepEqual(tool.input_schema.properties.sourceId!.enum, ["handbook"]);
      if (modelCalls === 1 && scenario.endsWith("revoked")) revoked = true;
      if (modelCalls === 2) {
        if (scenario.endsWith("revoked")) { assert.match(wire, /KNOWLEDGE_FORBIDDEN/); assert.doesNotMatch(wire, /APPROVED_EVIDENCE/); }
        else if (scenario === "invalid") assert.match(wire, /KNOWLEDGE_INVALID_REQUEST/);
        else assert.match(wire, /APPROVED_EVIDENCE/);
      }
      const invoke = modelCalls === 1 && !disabled;
      const delta = invoke ? { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: {
        name: "knowledge_search", arguments: JSON.stringify({ sourceId: "handbook", query: "question", keywords: ["question"] }),
      } }] } : { role: "assistant", content: scenario === "allowed" ? "Answer with approved evidence." : "无法取得该知识库证据；可以继续一般对话。" };
      return reply.header("content-type", "text/event-stream").send(messagesEncoder()([
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: invoke ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
      ].map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n"));
    });
    const modelUrl = await model.listen({ host: "127.0.0.1", port: 0 }); t.after(() => model.close());
    const client = runtimeClient({ runControlUrl: controlUrl, workspaceUrl: controlUrl, knowledgeUrl, workerId: "worker-a", secret: workerKey });
    const claim = (await client.claim())!;
    await executeClaim(client, claim, processExecutor({ apiKey: "test-key", baseUrl: modelUrl, maxToolCalls: 3 }), AbortSignal.timeout(20_000));
    const finished = await repository.get(actor, run.id);
    assert.equal(finished.state, "succeeded");
    assert.equal(modelCalls, disabled ? 1 : 2);
    assert.equal(retrievals, ["allowed", "invalid"].includes(scenario) ? 1 : 0);
    assert.ok(discoveryCalls >= 1);
    const records = (await db.query("SELECT envelope FROM run_control.outbox WHERE run_id=$1", [run.id])).rows.map(row => PublicEvent.parse(row.envelope));
    const warnings = records.filter(e => e.eventType === "run.status.v1").filter(e => e.payload.phase === "warning");
    assert.ok(warnings.some(e => e.payload.code === (scenario === "unavailable" ? "KNOWLEDGE_UNAVAILABLE" : "KNOWLEDGE_SOURCES_FILTERED")));
    if (scenario.endsWith("revoked")) assert.ok(warnings.some(e => e.payload.code === "KNOWLEDGE_FORBIDDEN"));
    if (scenario === "invalid") assert.ok(warnings.some(e => e.payload.code === "KNOWLEDGE_INVALID_REQUEST"));
    assert.doesNotMatch(JSON.stringify(warnings), /private-source|handbook|readers|APPROVED_EVIDENCE/);
    assert.equal(data.definition.knowledgeSources!.length, 2);
    if (data.definition.workflow) assert.equal((await repository.workflowProgress(actor, run.id)).steps[0]!.state, "succeeded");
    if (scenario !== "unavailable") await assert.rejects(client.knowledgeSources(claim, AbortSignal.timeout(2000)), /LEASE_LOST/);
  });
}
import { messagesEncoder } from "./messages-fixture.js";
