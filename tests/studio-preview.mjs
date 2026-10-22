// Disposable UI fixture only: no platform credentials, PostgreSQL, local IAM or external model access.
// Stop this process to discard all publications and conversations.
import Fastify from "fastify";
import { createWebApp } from "../dsh-agent-web/dist/app.js";
import { AgentDefinition, StudioPublish, StartConversation, CreateProject, UpdateProject } from "../dsh-agent-contracts/dist/index.js";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { sessionStore } from "../dsh-agent-web/dist/sessions.js";
import { SkillRepository } from "../dsh-agent-catalog/dist/skills.js";
const pg = new PGlite(); await pg.exec("CREATE SCHEMA web");
await pg.exec(await readFile(new URL("../dsh-agent-web/migrations/001_sessions.sql", import.meta.url), "utf8"));
const sessionsStore = sessionStore({ query: (sql, values) => pg.query(sql, values), transaction: fn => pg.transaction(tx => fn(tx)) }, "ab".repeat(32));
await pg.exec("CREATE SCHEMA catalog");
for (const file of ["001_initial.sql", "002_studio.sql", "003_skills.sql", "004_skill_lifecycle.sql"]) await pg.exec(await readFile(new URL("../dsh-agent-catalog/migrations/" + file, import.meta.url), "utf8"));
const packageBlobs = new Map(), skillActor = { uid: "ui-admin", tenantId: "ui-fixture", roles: ["tenant-admin"] };
const skillRepo = new SkillRepository({ query: (sql, values) => pg.query(sql, values), transaction: fn => pg.transaction(tx => fn(tx)) },
  { put: async (key, bytes) => { packageBlobs.set(key, bytes); }, get: async key => packageBlobs.get(key) });
const keys = await generateKeyPair("RS256"), jwk = { ...await exportJWK(keys.publicKey), kid: "fixture", alg: "RS256" }, codes = new Map();
const fixtureIssuer = "http://127.0.0.1:3081/realms/ui-fixture";
const mock = Fastify();
mock.get("/api/v1/skills", async () => skillRepo.list(skillActor));
mock.post("/api/v1/skills", async req => skillRepo.publish(skillActor, req.body));
mock.get("/api/v1/skills/:id/versions/:version", async req => skillRepo.get(skillActor, req.params.id, Number(req.params.version)));
mock.patch("/api/v1/skills/:id", async req => skillRepo.update(skillActor, req.params.id, req.body));
mock.delete("/api/v1/skills/:id", async req => skillRepo.lifecycle(skillActor, req.params.id, req.body, true));
mock.post("/api/v1/skills/:id/restore", async req => skillRepo.lifecycle(skillActor, req.params.id, req.body, false));
mock.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, body));
const base = { id: "document-agent", version: 1, name: "文档研究助手", description: "阅读工作区文档、提炼关键内容，将零散资料整理为有据可查的结论。", systemPrompt: "根据用户需求分析文档并简明作答。",
  model: { provider: "deepseek-official", name: "fixture-model" }, tools: ["workspace.list", "workspace.read"],
  skills: [{ id: "brief-answer", version: 1, description: "用简洁清晰的结构表达结论", instructions: "先给出结论，再列出关键依据。" }], execution: { maxTurns: 6, maxOutputTokens: 1024, timeoutSeconds: 90 } };
const workflow = { ...base, id: "review-flow", name: "文档审阅工作流", description: "初稿分析、条件复核和最终整理。每个步骤的权限与预算独立约束。", skills: [],
  workflow: { steps: [{ id: "draft", instructions: "分析", maxTurns: 2, tools: ["workspace.read"] }, { id: "review", instructions: "复核", maxTurns: 2, tools: [], whenPreviousContains: "需要复核" }, { id: "final", instructions: "总结", maxTurns: 1, tools: [] }] } };
const definitions = [base, workflow], studio = [], sessions = [], histories = new Map(), runs = [];
const starts = new Map();
const projects = [], projectCreates = new Map(), projectFiles = new Map();
mock.get("/api/v1/projects", async () => ({ items: projects, nextCursor: null }));
mock.post("/api/v1/projects", async (req, reply) => {
  const body = CreateProject.parse(req.body), key = req.headers["idempotency-key"];
  if (projectCreates.has(key)) return reply.code(201).send(projectCreates.get(key));
  const value = { id: randomUUID(), workspaceId: randomUUID(), ...body, revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  projects.push(value); projectCreates.set(key, value);
  projectFiles.set(value.workspaceId, [{ path: "README.txt", content: "合成项目共享文件：仅用于页面验收，没有访问真实工作区。", version: randomUUID(), sizeBytes: 100, updatedAt: new Date().toISOString() }]);
  return reply.code(201).send(value);
});
mock.get("/api/v1/projects/:id", async (req, reply) => projects.find(project => project.id === req.params.id) ?? reply.code(404).send({ error: { code: "NOT_FOUND" } }));
mock.patch("/api/v1/projects/:id", async (req, reply) => {
  const value = projects.find(project => project.id === req.params.id), body = UpdateProject.parse(req.body);
  if (!value) return reply.code(404).send({ error: { code: "NOT_FOUND" } });
  if (value.revision !== body.expectedRevision) return reply.code(409).send({ error: { code: "VERSION_CONFLICT" } });
  Object.assign(value, body.name === undefined ? {} : { name: body.name }, body.description === undefined ? {} : { description: body.description }, { revision: value.revision + 1 }); return value;
});
mock.get("/api/v1/workspaces/:id/files", async req => ({ items: (projectFiles.get(req.params.id) ?? []).map(({ content, ...file }) => file), nextCursor: null }));
mock.get("/api/v1/workspaces/:id/file", async (req, reply) => (projectFiles.get(req.params.id) ?? []).find(file => file.path === req.query.path) ?? reply.code(404).send({ error: { code: "NOT_FOUND" } }));
mock.get("/realms/ui-fixture/protocol/openid-connect/auth", async (req, reply) => { const code = randomUUID(); codes.set(code, req.query.nonce); return reply.redirect("http://localhost:3080/callback?" + new URLSearchParams({ state: req.query.state, code })); });
mock.get("/realms/ui-fixture/protocol/openid-connect/certs", async () => ({ keys: [jwk] }));
mock.post("/realms/ui-fixture/protocol/openid-connect/token", async req => {
  const input = new URLSearchParams(req.body), nonce = codes.get(input.get("code")); codes.delete(input.get("code"));
  return { access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 300, refresh_expires_in: 3600, token_type: "Bearer",
    ...(nonce ? { id_token: await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "fixture" }).setSubject("ui-admin").setIssuer(fixtureIssuer).setAudience("agent-web").setIssuedAt().setExpirationTime("5m").sign(keys.privateKey) } : {}) };
});
mock.post("/realms/ui-fixture/protocol/openid-connect/logout", async (_req, reply) => reply.code(204).send());
mock.get("/realms/ui-fixture/protocol/openid-connect/logout", async (_req, reply) => reply.redirect("http://localhost:3080/"));
mock.get("/api/v1/me", async () => ({ uid: "ui-admin", tenantId: "ui-fixture（内存演示）", roles: ["tenant-admin"] }));
mock.get("/api/v1/definitions", async () => ({ items: definitions.map(d => ({ id: d.id, version: d.version, name: d.name, description: d.description, tools: d.tools, isDefault: d.id === base.id, kind: d.workflow ? "workflow" : "agent" })) }));
mock.get("/api/v1/definitions/:id/versions/:version", async (req, reply) => definitions.find(d => d.id === req.params.id && d.version === Number(req.params.version)) ?? reply.code(404).send({ error: { code: "NOT_FOUND" } }));
mock.get("/api/v1/studio", async () => ({ enabled: true, canPublish: true, items: studio }));
mock.post("/api/v1/studio/agents", async req => {
  const data = StudioPublish.parse(req.body), template = definitions.find(d => d.id === data.base.id && d.version === data.base.version);
  const { slug, expectedVersion, base: reference, ...content } = data;
  const document = AgentDefinition.parse({ ...template, ...content, id: "ui-" + slug, version: expectedVersion + 1 });
  definitions.push(document); const previous = studio.find(item => item.id === document.id);
  const metadata = { id: document.id, slug: data.slug, version: document.version, base: data.base, updatedBy: "ui-admin", updatedAt: new Date().toISOString() };
  if (previous) Object.assign(previous, metadata); else studio.push(metadata);
  return document;
});
mock.get("/api/v1/sessions", async req => ({ items: sessions.filter(session => !req.query.projectId || session.projectId === req.query.projectId), nextCursor: null }));
mock.post("/api/v1/sessions", async req => {
  const session = { id: randomUUID(), title: req.body.title, agentDefinitionId: req.body.definition.id, agentDefinitionVersion: req.body.definition.version, workspaceId: randomUUID(), archived: false, revision: 1, createdAt: new Date().toISOString() };
  sessions.unshift(session); histories.set(session.id, []); return session;
});
mock.get("/api/v1/sessions/:id/history", async req => ({ items: histories.get(req.params.id), nextCursor: null }));
function sendFixture(sessionId, content) {
  const message = { id: randomUUID(), sessionId, role: "user", content, createdAt: new Date().toISOString() };
  histories.get(sessionId).push(message);
  const run = { id: randomUUID(), sessionId, messageId: message.id, state: "running", output: null }; runs.unshift(run);
  setTimeout(() => { run.state = "succeeded"; run.output = "这是内存夹具的模拟回答，用于验证页面与状态交互，没有调用真实模型。";
    histories.get(sessionId).push({ id: randomUUID(), sessionId, role: "assistant", replyToMessageId: message.id, content: run.output }); }, 2000);
  return message;
}
mock.post("/api/v1/sessions/:id/messages", async req => sendFixture(req.params.id, req.body.content));
mock.post("/api/v1/sessions/start", async (req, reply) => {
  const data = StartConversation.parse(req.body), key = req.headers["idempotency-key"];
  if (starts.has(key)) {
    const old = starts.get(key);
    if (old.hash !== JSON.stringify(data)) return reply.code(409).send({ error: { code: "IDEMPOTENCY_CONFLICT" } });
    return reply.code(202).send(old.result);
  }
  const session = { id: randomUUID(), title: data.title, agentDefinitionId: data.definition.id, agentDefinitionVersion: data.definition.version,
    workspaceId: data.projectId ? projects.find(project => project.id === data.projectId).workspaceId : randomUUID(), ...(data.projectId ? { projectId: data.projectId } : {}), archived: false, revision: 1, createdAt: new Date().toISOString() };
  sessions.unshift(session); histories.set(session.id, []);
  const result = { session, message: sendFixture(session.id, data.content) };
  starts.set(key, { hash: JSON.stringify(data), result });
  return reply.code(202).send(result);
});
mock.get("/api/v1/runs", async req => ({ items: runs.filter(run => run.sessionId === req.query.sessionId), nextCursor: null }));
mock.get("/api/v1/runs/:id/workflow", async req => { const run = runs.find(item => item.id === req.params.id); return { runId: run.id, state: run.state, enabled: true, steps: [{ id: "draft", state: run.state === "succeeded" ? "succeeded" : "running" }] }; });
mock.post("/api/v1/sessions/:id/subscription", async () => ({ token: "fixture-capability" }));
mock.get("/events/v1/sessions/:id", async (req, reply) => {
  const run = runs.find(item => item.sessionId === req.params.id);
  return reply.type("text/event-stream").send("id: 1\ndata: " + JSON.stringify({ eventType: "run.status.v1", payload: { messageId: run.messageId, runId: run.id, phase: "waiting_model" } }) + "\n\n");
});
const backend = await mock.listen({ host: "127.0.0.1", port: 3081 });
const web = createWebApp({ apiUrl: backend, streamUrl: backend, publicOrigin: "http://localhost:3080", issuer: fixtureIssuer, clientId: "agent-web", sessions: sessionsStore });
await web.listen({ host: "127.0.0.1", port: 3080 });
console.log("Disposable UI fixture: http://localhost:3080 (in-memory only; no real identity, database or model)");
const stop = async () => { await web.close(); await mock.close(); await pg.close(); };
process.once("SIGINT", () => void stop()); process.once("SIGTERM", () => void stop());
