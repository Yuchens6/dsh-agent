import {ObjectChange,ObjectRequest} from "@dsh-agent/contracts";
import { ShelfQuery, ApplicationBinding, TeachingCommand, TeachingRequest, MemoryManage, MemoryRequest, MemoryList } from "@dsh-agent/contracts";
import { MemoryError } from "@dsh-agent/memory/store";
import { instrumentHttp, requestLogging } from "@dsh-agent/observability";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ResourceId, IdentityId, RunListQuery, RunLease, FinishRun, WorkspaceAuthorizationRequest, type WorkspaceRunReference, type WorkspaceCapability, type Principal, type ExecutionInput, type Run } from "@dsh-agent/contracts";
import { RunError, type RunRepository } from "./repository.js";
import { registerMetrics, type MetricsOptions } from "./metrics.js";
import { WorkerUsageReport } from "@dsh-agent/contracts";
import { DatabaseCapacityError } from "./capacity.js";
import { KnowledgeAuthorizationRequest } from "@dsh-agent/contracts";
import { MODEL_OUTPUT_MAX_JSON_BYTES } from "@dsh-agent/contracts";
import { PageQuery } from "@dsh-agent/contracts";
import { ClaimOptions, RunInputRequest,SessionRenewal } from "@dsh-agent/contracts";
export function createRunControlApp(options: {
  repository: RunRepository;
  preview?: (worker: string, id: string, body: unknown) => Promise<unknown>;
  metrics?: MetricsOptions;
  authenticateChat?: (header?: string) => Promise<Principal>;
  authenticateApi: (header?: string) => Promise<Principal>;
  authenticateWorker: (header?: string) => Promise<string>;
  resolveInput?: (actor: Principal, run: Run,mode?:"full"|"native") => Promise<ExecutionInput>;
  reserveQuota?: (actor: Principal, input: ExecutionInput, deadlineAt: string) => Promise<void>;
  authenticateWorkspace?: (header?: string) => Promise<void>;
  signWorkspaceCapability?: (reference: WorkspaceRunReference, expiresAt: number) => Promise<WorkspaceCapability>;
  authenticateKnowledge?: (header?: string) => Promise<void>;
  signKnowledgeCapability?: (reference: WorkspaceRunReference, expiresAt: number) => Promise<WorkspaceCapability>;
  authenticateCapacity?: (header?: string) => Promise<void>;
  ready: () => Promise<void>; logger?: boolean;
}) {
  const app = Fastify({ logController: requestLogging(), bodyLimit: 256 * 1024, genReqId: () => randomUUID(),
    logger: options.logger ? { redact: ["req.headers.authorization", "req.headers.cookie"] } : false });
  instrumentHttp(app, "dsh-agent-run-control");
  app.setErrorHandler((err, req, reply) => {
    const status = err instanceof RunError || err instanceof MemoryError ? err.status : err instanceof z.ZodError ? 400 :
      err instanceof Error && "statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : 500;
    const code = err instanceof DatabaseCapacityError ? "DEPENDENCY_UNAVAILABLE" : err instanceof RunError || err instanceof MemoryError ? err.code : status < 500 ? "INVALID_REQUEST" : "INTERNAL_ERROR";
    if(status===503) reply.header("retry-after",1);
    reply.code(status).send({ error: { code, message: code, requestId: req.id } });
  });
  app.addHook("onSend", async (req, reply) => { reply.header("cache-control", "no-store").header("x-request-id", req.id); });
  registerMetrics(app, options.metrics);
  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health/ready", async (_req, reply) => {
    try { await options.ready(); return { status: "ok" }; }
    catch { return reply.code(503).send({ status: "unavailable" }); }
  });
  app.get("/internal/v1/settled-messages", async req => {
    if (!options.authenticateChat) throw new RunError(401, "UNAUTHENTICATED");
    const actor = await options.authenticateChat(req.headers.authorization);
    const { sessionId } = z.object({ sessionId: ResourceId }).strict().parse(req.query);
    return options.repository.settledMessages(actor, sessionId);
  });
  const id = (params: unknown) => ResourceId.parse((params as { runId: string }).runId);
  app.register(async routes => {
    const actors = new WeakMap<object, Principal>();
    routes.addHook("onRequest", async req => { actors.set(req, await options.authenticateApi(req.headers.authorization)); });
    const objectPath=z.object({workspaceId:ResourceId});
    routes.get("/objects/:workspaceId",async req=>options.repository.objects(actors.get(req)!,objectPath.parse(req.params).workspaceId));
    routes.get("/objects/:workspaceId/history/:revision",async req=>{
      const {workspaceId,revision}=objectPath.extend({revision:z.coerce.number().int().positive()}).parse(req.params);
      return options.repository.objectVersion(actors.get(req)!,workspaceId,revision);
    });
    routes.post("/objects/:workspaceId",async req=>{
      const {change,binding}=ObjectChange.parse(req.body);
      return options.repository.objects(actors.get(req)!,objectPath.parse(req.params).workspaceId,change,binding);
    });
    routes.get("/teaching/:workspaceId",async req=>options.repository.teaching(actors.get(req)!,
      z.object({workspaceId:ResourceId}).parse(req.params).workspaceId));
    routes.get("/teaching/:workspaceId/storage",async req=>{
      const {workspaceId}=z.object({workspaceId:ResourceId}).parse(req.params);
      return options.repository.teachingStorage(actors.get(req)!,workspaceId);
    });
    routes.get("/teaching/:workspaceId/materials",async req=>{
      const {workspaceId}=z.object({workspaceId:ResourceId}).parse(req.params);
      return options.repository.teachingShelf(actors.get(req)!,workspaceId,ShelfQuery.parse(req.query));
    });
    routes.get("/teaching/:workspaceId/assets/:assetId/versions/:version",async req=>{
      const {workspaceId,assetId,version}=z.object({workspaceId:ResourceId,assetId:z.uuid(),version:z.coerce.number().int().positive().max(2147483647)}).parse(req.params);
      return options.repository.teachingAsset(actors.get(req)!,workspaceId,assetId,version);
    });
    routes.get("/teaching/:workspaceId/history/:revision",async req=>{
      const {workspaceId,revision}=z.object({workspaceId:ResourceId,revision:z.coerce.number().int().positive()}).parse(req.params);
      return options.repository.teachingVersion(actors.get(req)!,workspaceId,revision);
    });
    routes.post("/teaching/:workspaceId",{bodyLimit:MODEL_OUTPUT_MAX_JSON_BYTES},async req=>{
      const {workspaceId}=z.object({workspaceId:ResourceId}).parse(req.params);
      const body=z.union([TeachingCommand,z.object({change:TeachingCommand,binding:ApplicationBinding}).strict()]).parse(req.body);
      return "binding" in body ? options.repository.teaching(actors.get(req)!,workspaceId,body.change,body.binding)
        : options.repository.teaching(actors.get(req)!,workspaceId,body);
    });
    routes.get("/memories", async req => options.repository.memories(actors.get(req)!,undefined,MemoryList.parse(req.query).after));
    routes.post("/memories", async req => options.repository.memories(actors.get(req)!,MemoryManage.parse(req.body)));
    routes.get("/runs", async req => options.repository.list(actors.get(req)!, RunListQuery.parse(req.query)));
    routes.get("/runs/:runId", async req => options.repository.get(actors.get(req)!, id(req.params)));
    routes.get("/runs/:runId/skills",async req=>options.repository.skillCalls(actors.get(req)!,id(req.params),PageQuery.parse(req.query)));
    routes.get("/runs/:runId/workflow", async req => {
      z.object({}).strict().parse(req.query);
      return options.repository.workflowProgress(actors.get(req)!, id(req.params));
    });
    routes.post("/runs/:runId/cancel", async req => {
      z.object({}).strict().optional().parse(req.body);
      return options.repository.cancel(actors.get(req)!, id(req.params));
    });
  }, { prefix: "/internal/v1" });
  app.register(async routes => {
    const workers = new WeakMap<object, string>();
    routes.addHook("onRequest", async req => {
      workers.set(req, await options.authenticateWorker(req.headers.authorization));
      z.object({}).strict().parse(req.query);
    });
    routes.post("/claim", async req => {
      const { pool } = ClaimOptions.parse(req.body ?? {});
      return { claim: await options.repository.claim(workers.get(req)!, pool) };
    });
    routes.post("/sessions/renew",async req=>options.repository.renewSessions(workers.get(req)!,SessionRenewal.parse(req.body).sessionIds));
    routes.post("/runs/:runId/objects",async req=>{
      const {operation,...lease}=ObjectRequest.parse(req.body);
      return options.repository.objectTool(workers.get(req)!,id(req.params),lease,operation);
    });
    routes.post("/runs/:runId/teaching",async req=>{
      const {operation,...lease}=TeachingRequest.parse(req.body);
      return options.repository.teachingTool(workers.get(req)!,id(req.params),lease,operation);
    });
    routes.post("/runs/:runId/memory", async req => {
      const { operation, ...lease } = MemoryRequest.parse(req.body);
      return options.repository.memory(workers.get(req)!,id(req.params),lease,operation);
    });
    routes.post("/runs/:runId/heartbeat", async req =>
      options.repository.heartbeat(workers.get(req)!, id(req.params), RunLease.parse(req.body)));
    routes.post("/runs/:runId/input", async req => {
      if (!options.resolveInput) throw new RunError(503, "DEPENDENCY_UNAVAILABLE");
      const {historyMode="full",...lease}=RunInputRequest.parse(req.body);
      return options.repository.input(workers.get(req)!, id(req.params), lease, options.resolveInput, options.reserveQuota,historyMode);
    });
    routes.post("/runs/:runId/workspace-capability", async req => {
      if (!options.signWorkspaceCapability) throw new RunError(503, "DEPENDENCY_UNAVAILABLE");
      return options.repository.workspaceCapability(workers.get(req)!, id(req.params), RunLease.parse(req.body), options.signWorkspaceCapability);
    });
    routes.post("/runs/:runId/knowledge-capability", async req => {
      if (!options.signKnowledgeCapability) throw new RunError(503, "DEPENDENCY_UNAVAILABLE");
      return options.repository.knowledgeCapability(workers.get(req)!, id(req.params), RunLease.parse(req.body), options.signKnowledgeCapability);
    });
    routes.post("/runs/:runId/result", { bodyLimit: MODEL_OUTPUT_MAX_JSON_BYTES }, async req =>
      options.repository.finish(workers.get(req)!, id(req.params), FinishRun.parse(req.body)));
    routes.post("/runs/:runId/usage", async req => {
      const body = WorkerUsageReport.parse(req.body);
      return options.repository.reportUsage(workers.get(req)!, id(req.params), body.lease, body.report);
    });
    if (options.preview) routes.post("/runs/:runId/preview", { bodyLimit: 128 * 1024 }, async req =>
      options.preview!(workers.get(req)!, id(req.params), req.body));
    routes.post("/runs/:runId/progress", { bodyLimit: MODEL_OUTPUT_MAX_JSON_BYTES }, async req => options.repository.reportProgress(workers.get(req)!, id(req.params), req.body));
    routes.post("/runs/:runId/release", async req =>
      options.repository.release(workers.get(req)!, id(req.params), RunLease.parse(req.body)));
  }, { prefix: "/worker/v1" });
  app.register(async routes => {
    routes.addHook("onRequest", async req => {
      if (!options.authenticateWorkspace) throw new RunError(401, "UNAUTHENTICATED");
      await options.authenticateWorkspace(req.headers.authorization);
      z.object({}).strict().parse(req.query);
    });
    routes.post("/workspace", async req => options.repository.authorizeWorkspace(WorkspaceAuthorizationRequest.parse(req.body)));
  }, { prefix: "/authorization/v1" });
  app.post("/authorization/v1/knowledge", { onRequest: async req => {
    if (!options.authenticateKnowledge) throw new RunError(401, "UNAUTHENTICATED");
    await options.authenticateKnowledge(req.headers.authorization);
  } }, async req => {
    z.object({}).strict().parse(req.query);
    return options.repository.authorizeKnowledge(KnowledgeAuthorizationRequest.parse(req.body));
  });
  app.post("/authorization/v1/knowledge-sources", { onRequest: async req => {
    if (!options.authenticateKnowledge) throw new RunError(401, "UNAUTHENTICATED");
    await options.authenticateKnowledge(req.headers.authorization);
  } }, async req => {
    z.object({}).strict().parse(req.query);
    return options.repository.authorizeKnowledgeSources(req.body);
  });
  app.get("/capacity/v1/depth", { onRequest: async req => {
    if (!options.authenticateCapacity) throw new RunError(401, "UNAUTHENTICATED");
    await options.authenticateCapacity(req.headers.authorization);
  } }, async req => {
    const query = z.object({ tenantId: IdentityId.optional() }).strict().parse(req.query);
    return options.repository.queueDepth(query.tenantId);
  });
  return app;
}
