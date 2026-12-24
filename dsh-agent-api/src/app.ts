import {ObjectCommand,ObjectView,ObjectVersion} from "@dsh-agent/contracts";
import { TeachingStorage,TeachingShelf,ShelfQuery, TeachingAsset, TeachingVersion, TeachingCommand, TeachingView, MemoryList, MemoryManage, MemoryPage } from "@dsh-agent/contracts";
import { ArtifactStream } from "./download.js";
import { instrumentHttp, requestLogging } from "@dsh-agent/observability";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CreateSession, StartConversation, StartedConversation, IdempotencyKey, SendMessage, SessionUpgrade, ResourceId, Session, SessionPage,
  Message, MessagePage, PageQuery, Subscription, Workspace, FileMetadata, TextFile, WriteTextFile,
  FileQuery, DeleteFileQuery, DeleteFileResult, FileListQuery, FilePage, DefinitionPage, AgentDefinition, IdentityId, ArtifactDownloadQuery,
  Run, RunPage, RunListQuery, type Principal } from "@dsh-agent/contracts";
import { ApiError, type ChatClient, type CallContext } from "./chat-client.js";
import { Admission } from "./admission.js";
import type { DistributedRateLimiter } from "./rate-limit.js";
import { QuotaUsage, AuditPage, UpdateSession, ModelUsageQuery, ModelUsageSummary, WorkflowProgress, PointsBalance, PointsLedgerPage, StudioState, StudioPublish } from "@dsh-agent/contracts";
import { SkillUpload, SkillUpdate, SkillRevision, SkillPage, SkillDetail, SkillSummary, MODEL_OUTPUT_MAX_JSON_BYTES } from "@dsh-agent/contracts";
import { CreateProject, UpdateProject, Project, ProjectPage, SessionListQuery } from "@dsh-agent/contracts";
import { FileChangeQuery,FileChangePage,FileDiff } from "@dsh-agent/contracts";
import { SkillCallPage } from "@dsh-agent/contracts";
import { SessionFileQuery, SessionFilePage } from "@dsh-agent/contracts";
import { AttachmentUpload,UploadedAttachment,AttachmentBytes,AttachmentConfig,AttachmentPage,UPLOAD_JSON_MAX_BYTES } from "@dsh-agent/contracts";

export function createApiApp(options: {
  authenticate: (header?: string) => Promise<Principal>; chat: ChatClient; logger?: boolean;
  workspace?: ChatClient; catalog?: ChatClient; runs?: ChatClient;
  quota?: ChatClient; audit?: ChatClient;
  maxInFlight?: number;
  rateLimiter?: DistributedRateLimiter;
}) {
  const app = Fastify({ logController: requestLogging(), bodyLimit: 512 * 1024, requestTimeout:30000, connectionTimeout:15000, genReqId: () => randomUUID(),
    logger: options.logger ? { redact: ["req.headers.authorization", "req.headers.cookie"] } : false });
  instrumentHttp(app, "dsh-agent-api");
  app.setErrorHandler((err, req, reply) => {
    const status = err instanceof ApiError ? err.status : err instanceof z.ZodError ? 400 :
      (err instanceof Error && "statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : 500);
    const code = err instanceof ApiError ? err.code : status < 500 ? "INVALID_REQUEST" : "INTERNAL_ERROR";
    if (status === 429 || status === 503) reply.header("retry-after", err instanceof ApiError ? err.retryAfter : 1);
    reply.code(status).send({ error: { code, message: code, requestId: req.id } });
  });
  app.addHook("onSend", async (req, reply) => { reply.header("x-request-id", req.id).header("cache-control", "no-store"); });
  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health/ready", async () => ({ status: "ok" }));
  app.register(async routes => {
    const admission = new Admission(options.maxInFlight ?? 128);
    const releases = new WeakMap<object, () => void>();
    // 认证和正文解析前门禁，健康检查不占业务槽位。
    routes.addHook("onRequest", async (req,reply) => {
      const release = admission.enter();
      if (!release) throw new ApiError(503,"DEPENDENCY_UNAVAILABLE");
      releases.set(req,release);
      // 正文接收完毕后的客户端断开不一定触发 onRequestAbort。
      reply.raw.once("close",release);
    });
    routes.addHook("onResponse", async req => { releases.get(req)?.(); releases.delete(req); });
    routes.addHook("onRequestAbort", async req => { releases.get(req)?.(); releases.delete(req); });
    routes.addHook("onTimeout", async req => { releases.get(req)?.(); releases.delete(req); });
    const contexts = new WeakMap<object, CallContext>();
    routes.addHook("onRequest", async (req, reply) => {
      let actor: Principal;
      try { actor = await options.authenticate(req.headers.authorization); }
      catch { throw new ApiError(401, "UNAUTHENTICATED"); }
      if (options.rateLimiter) {
        const decision = await options.rateLimiter.check(actor);
        if (!decision.allowed) throw new ApiError(429, "QUOTA_EXCEEDED", decision.retryAfterSeconds);
      }
      if(reply.raw.destroyed) throw new ApiError(503,"DEPENDENCY_UNAVAILABLE");
      const controller = new AbortController();
      req.raw.once("aborted", () => controller.abort());
      reply.raw.once("close", () => { if (!reply.raw.writableEnded) controller.abort(); });
      contexts.set(req, { actor, requestId: req.id, signal: controller.signal });
    });
    const ctx = (req: object) => contexts.get(req)!;
    const sessionPath = (params: unknown) => "/sessions/" +
      ResourceId.parse((params as { sessionId: string }).sessionId);
    const pageQuery = (query: unknown) => {
      const page = PageQuery.parse(query);
      const q = new URLSearchParams({ limit: String(page.limit) });
      if (page.after) q.set("after", page.after);
      return "?" + q;
    };
    routes.get("/me", async req => ctx(req).actor);
    routes.get("/attachments/config",async req=>options.chat(ctx(req),"GET","/attachments/config",AttachmentConfig));
    routes.post("/attachments",{bodyLimit:UPLOAD_JSON_MAX_BYTES},async(req,reply)=>{
      z.object({}).strict().parse(req.query);
      return reply.code(201).send(await options.chat(ctx(req),"POST","/attachments",UploadedAttachment,AttachmentUpload.parse(req.body),IdempotencyKey.parse(req.headers["idempotency-key"])));
    });
    routes.get("/attachments/:attachmentId/download",async(req,reply)=>{
      z.object({}).strict().parse(req.query);const id=ResourceId.parse((req.params as {attachmentId:string}).attachmentId);
      const file=await options.chat(ctx(req),"GET","/attachments/"+id,AttachmentBytes);
      const bytes=Buffer.from(file.dataBase64,"base64");
      if(file.id!==id || bytes.length!==(file.image??file.file)!.bytes || bytes.toString("base64")!==file.dataBase64)throw new ApiError(503,"DEPENDENCY_UNAVAILABLE");
      const extension=file.image?.mediaType.split("/")[1]!.replace("jpeg","jpg");
      const name=file.file?.name??(file.image!.name??"image").replace(/\.[^.]*$/,"")+"."+extension;
      const encoded=encodeURIComponent(name).replace(/['()*]/g,c=>"%"+c.charCodeAt(0).toString(16));
      return reply.type(file.image?.mediaType??file.mediaType!).header("content-disposition",`attachment; filename="attachment"; filename*=UTF-8''${encoded}`).header("x-content-type-options","nosniff").send(bytes);
    });
    routes.get("/sessions/:sessionId/attachments",async req=>{
      const id=ResourceId.parse((req.params as {sessionId:string}).sessionId);
      return options.chat(ctx(req),"GET",`/sessions/${id}/attachments`+pageQuery(req.query),AttachmentPage);
    });
    routes.get("/projects", async req => options.chat(ctx(req), "GET", "/projects" + pageQuery(req.query), ProjectPage));
    routes.post("/projects", async (req, reply) => {
      z.object({}).strict().parse(req.query);
      return reply.code(201).send(await options.chat(ctx(req), "POST", "/projects", Project, CreateProject.parse(req.body), IdempotencyKey.parse(req.headers["idempotency-key"])));
    });
    const projectPath = (params: unknown) => "/projects/" + ResourceId.parse((params as { projectId: string }).projectId);
    routes.get("/projects/:projectId", async req => options.chat(ctx(req), "GET", projectPath(req.params), Project));
    routes.patch("/projects/:projectId", async req => {
      z.object({}).strict().parse(req.query);
      return options.chat(ctx(req), "PATCH", projectPath(req.params), Project, UpdateProject.parse(req.body));
    });
    routes.get("/points", async req => {
      z.object({}).strict().parse(req.query);
      if (!options.quota) throw new ApiError(503,"DEPENDENCY_UNAVAILABLE");
      return options.quota(ctx(req),"GET","/points",PointsBalance);
    });
    routes.get("/points/ledger", async req => {
      const query = pageQuery(req.query);
      if (!options.quota) throw new ApiError(503,"DEPENDENCY_UNAVAILABLE");
      return options.quota(ctx(req),"GET","/points/ledger" + query,PointsLedgerPage);
    });
    routes.get("/quota", async req => {
      z.object({}).strict().parse(req.query);
      if (!options.quota) throw new ApiError(503, "DEPENDENCY_UNAVAILABLE");
      return options.quota(ctx(req), "GET", "/quota", QuotaUsage);
    });
    routes.get("/audit", async req => {
      if (!options.audit) throw new ApiError(503, "DEPENDENCY_UNAVAILABLE");
      return options.audit(ctx(req), "GET", "/audit" + pageQuery(req.query), AuditPage);
    });
    routes.get("/usage", async req => {
      const query = ModelUsageQuery.parse(req.query);
      if (!options.quota) throw new ApiError(503, "DEPENDENCY_UNAVAILABLE");
      return options.quota(ctx(req), "GET", "/usage" + (query.day ? "?day=" + query.day : ""), ModelUsageSummary);
    });
    const workspace: ChatClient = (...args) => {
      if (!options.workspace) throw new ApiError(503, "DEPENDENCY_UNAVAILABLE");
      return options.workspace(...args);
    };
    routes.get("/sessions/:sessionId/files",async req=>{
      const sessionId=ResourceId.parse((req.params as {sessionId:string}).sessionId),query=SessionFileQuery.parse(req.query);
      const session=await options.chat(ctx(req),"GET","/sessions/"+sessionId,Session);
      if(session.id!==sessionId)throw new ApiError(503,"DEPENDENCY_UNAVAILABLE");
      if(!session.workspaceId)return {sessionId,workspaceId:null,items:[],nextCursor:null};
      const suffix=new URLSearchParams({limit:String(query.limit),...(query.after?{after:query.after}:{})});
      const page=await workspace(ctx(req),"GET",`/workspaces/${session.workspaceId}/sessions/${sessionId}/files?${suffix}`,SessionFilePage);
      if(page.sessionId!==sessionId || page.workspaceId!==session.workspaceId)throw new ApiError(503,"DEPENDENCY_UNAVAILABLE");
      return page;
    });
    const catalog: ChatClient = (...args) => {
      if (!options.catalog) throw new ApiError(503, "DEPENDENCY_UNAVAILABLE");
      return options.catalog(...args);
    };
    const workspacePath = (params: unknown) => "/workspaces/" +
      ResourceId.parse((params as { workspaceId: string }).workspaceId);
    const queryString = (query: Record<string, unknown>) =>
      "?" + new URLSearchParams(Object.entries(query).filter(([,v]) => v !== undefined).map(([k,v]) => [k, String(v)]));
    const runs: ChatClient = (...args) => {
      if (!options.runs) throw new ApiError(503, "DEPENDENCY_UNAVAILABLE");
      return options.runs(...args);
    };
    const runPath = (params: unknown) => "/runs/" + ResourceId.parse((params as { runId: string }).runId);
    routes.get("/projects/:projectId/objects",async req=>{
      const project=await options.chat(ctx(req),"GET",projectPath(req.params),Project);
      return runs(ctx(req),"GET","/objects/"+project.workspaceId,ObjectView);
    });
    routes.get("/projects/:projectId/objects/history/:revision",async req=>{
      const revision=z.object({revision:z.coerce.number().int().positive()}).parse(req.params).revision;
      const project=await options.chat(ctx(req),"GET",projectPath(req.params),Project);
      return runs(ctx(req),"GET","/objects/"+project.workspaceId+"/history/"+revision,ObjectVersion);
    });
    routes.post("/projects/:projectId/objects",async req=>{
      const change=ObjectCommand.parse(req.body);
      const project=await options.chat(ctx(req),"GET",projectPath(req.params),Project);
      const target="/objects/"+project.workspaceId;
      if(change.action!=="bind")return runs(ctx(req),"POST",target,ObjectView,{change});
      const {id,version}=change.definition;
      const approved=await catalog(ctx(req),"GET","/definitions/"+id+"/versions/"+version,AgentDefinition);
      if(!approved.objectPolicy || approved.id!==id || approved.version!==version)throw new ApiError(403,"FORBIDDEN");
      return runs(ctx(req),"POST",target,ObjectView,{change,binding:{definition:change.definition,policy:approved.objectPolicy}});
    });
    routes.get("/projects/:projectId/teaching", async req => {
      const project=await options.chat(ctx(req),"GET",projectPath(req.params),Project);
      return runs(ctx(req),"GET","/teaching/"+project.workspaceId,TeachingView);
    });
    routes.get("/projects/:projectId/teaching/storage",async req=>{
      const project=await options.chat(ctx(req),"GET",projectPath(req.params),Project);
      return runs(ctx(req),"GET","/teaching/"+project.workspaceId+"/storage",TeachingStorage);
    });
    routes.get("/projects/:projectId/teaching/materials",async req=>{
      const query=ShelfQuery.parse(req.query);
      const search=new URLSearchParams(Object.entries(query).map(([k,v])=>[k,String(v)]));
      const project=await options.chat(ctx(req),"GET",projectPath(req.params),Project);
      return runs(ctx(req),"GET","/teaching/"+project.workspaceId+"/materials?"+search,TeachingShelf);
    });
    routes.get("/projects/:projectId/teaching/assets/:assetId/versions/:version",async req=>{
      const {assetId,version}=z.object({assetId:z.uuid(),version:z.coerce.number().int().positive().max(2147483647)}).parse(req.params);
      const project=await options.chat(ctx(req),"GET",projectPath(req.params),Project);
      return runs(ctx(req),"GET","/teaching/"+project.workspaceId+"/assets/"+assetId+"/versions/"+version,TeachingAsset);
    });
    routes.get("/projects/:projectId/teaching/history/:revision", async req=>{
      const revision=z.object({revision:z.coerce.number().int().positive()}).parse(req.params).revision;
      const project=await options.chat(ctx(req),"GET",projectPath(req.params),Project);
      return runs(ctx(req),"GET","/teaching/"+project.workspaceId+"/history/"+revision,TeachingVersion);
    });
    routes.post("/projects/:projectId/teaching",{bodyLimit:MODEL_OUTPUT_MAX_JSON_BYTES}, async req => {
      const change=TeachingCommand.parse(req.body);
      const project=await options.chat(ctx(req),"GET",projectPath(req.params),Project);
      if ("definition" in change && change.definition) {
        const {id,version}=change.definition;
        const approved=await catalog(ctx(req),"GET","/definitions/"+id+"/versions/"+version,AgentDefinition);
        if(approved.id!==id || approved.version!==version || !approved.application) throw new ApiError(403,"FORBIDDEN");
        const binding={definition:change.definition,policy:approved.application};
        return runs(ctx(req),"POST","/teaching/"+project.workspaceId,TeachingView,{change,binding});
      }
      return runs(ctx(req),"POST","/teaching/"+project.workspaceId,TeachingView,change);
    });
    routes.get("/memories", async req =>
      runs(ctx(req),"GET","/memories"+queryString(MemoryList.parse(req.query)),MemoryPage));
    routes.post("/memories", async req =>
      runs(ctx(req),"POST","/memories",MemoryPage,MemoryManage.parse(req.body)));
    routes.get("/runs", async req => runs(ctx(req), "GET", "/runs" + queryString(RunListQuery.parse(req.query)), RunPage));
    routes.get("/runs/:runId", async req => runs(ctx(req), "GET", runPath(req.params), Run));
    routes.get("/runs/:runId/skills",async req=>runs(ctx(req),"GET",runPath(req.params)+"/skills"+queryString(PageQuery.parse(req.query)),SkillCallPage));
    routes.get("/runs/:runId/workflow", async req => {
      z.object({}).strict().parse(req.query);
      return runs(ctx(req), "GET", runPath(req.params) + "/workflow", WorkflowProgress);
    });
    routes.post("/runs/:runId/cancel", async req => {
      z.object({}).strict().optional().parse(req.body);
      return runs(ctx(req), "POST", runPath(req.params) + "/cancel", Run);
    });
    routes.post("/workspaces/ensure", async req => {
      z.object({}).strict().optional().parse(req.body);
      return workspace(ctx(req), "POST", "/workspaces/ensure", Workspace);
    });
    routes.get("/workspaces/:workspaceId", async req => workspace(ctx(req), "GET", workspacePath(req.params), Workspace));
    routes.get("/workspaces/:workspaceId/changes",async req=>workspace(ctx(req),"GET",workspacePath(req.params)+"/changes"+queryString(FileChangeQuery.parse(req.query)),FileChangePage));
    routes.get("/workspaces/:workspaceId/changes/:changeId",async req=>{
      z.object({}).strict().parse(req.query);
      return workspace(ctx(req),"GET",workspacePath(req.params)+"/changes/"+ResourceId.parse((req.params as {changeId:string}).changeId),FileDiff);
    });
    routes.get("/workspaces/:workspaceId/files", async req =>
      workspace(ctx(req), "GET", workspacePath(req.params) + "/files" + queryString(FileListQuery.parse(req.query)), FilePage));
    routes.get("/workspaces/:workspaceId/file", async req =>
      workspace(ctx(req), "GET", workspacePath(req.params) + "/file" + queryString(FileQuery.parse(req.query)), TextFile));
    routes.get("/workspaces/:workspaceId/download", async (req,reply) => {
      const query = ArtifactDownloadQuery.parse(req.query);
      const file = await workspace(ctx(req),"GET",workspacePath(req.params)+"/download"+queryString(query),ArtifactStream);
      if (file.path !== query.path || file.version !== query.version) {
        file.body.destroy();
        throw new ApiError(503,"DEPENDENCY_UNAVAILABLE");
      }
      reply.header("content-length", file.sizeBytes);
      const filename=encodeURIComponent(file.path.split("/").at(-1)!).replace(/['()*]/g,c=>"%"+c.charCodeAt(0).toString(16));
      const fallback=file.path.split("/").at(-1)!.replace(/[^A-Za-z0-9._-]/g,"_");
      return reply.type(file.mediaType).header("x-content-type-options","nosniff")
        .header("content-disposition",`attachment; filename="${fallback}"; filename*=UTF-8''${filename}`).send(file.body);
    });
    routes.put("/workspaces/:workspaceId/file", { bodyLimit: UPLOAD_JSON_MAX_BYTES }, async req => {
      z.object({}).strict().parse(req.query);
      return workspace(ctx(req), "PUT", workspacePath(req.params) + "/file", FileMetadata, WriteTextFile.parse(req.body));
    });
    routes.delete("/workspaces/:workspaceId/file", async req =>
      workspace(ctx(req), "DELETE", workspacePath(req.params) + "/file" + queryString(DeleteFileQuery.parse(req.query)),
        DeleteFileResult));
    routes.get("/definitions", async req => catalog(ctx(req), "GET", "/definitions", DefinitionPage));
    routes.get("/studio", async req => catalog(ctx(req), "GET", "/studio", StudioState));
    routes.get("/skills", async req => {
      z.object({}).strict().parse(req.query); return catalog(ctx(req), "GET", "/skills", SkillPage);
    });
    routes.post("/skills", async req => {
      z.object({}).strict().parse(req.query); const data = SkillUpload.parse(req.body);
      if (data.visibility === "tenant" && !ctx(req).actor.roles.includes("tenant-admin")) throw new ApiError(403, "FORBIDDEN");
      return catalog(ctx(req), "POST", "/skills", SkillSummary, data);
    });
    routes.patch("/skills/:id", async req => {
      z.object({}).strict().parse(req.query);
      return catalog(ctx(req), "PATCH", "/skills/" + IdentityId.parse((req.params as { id: string }).id), SkillSummary, SkillUpdate.parse(req.body));
    });
    routes.get("/skills/:id/versions/:version", async req => {
      z.object({}).strict().parse(req.query);
      const params = z.object({ id: IdentityId, version: z.coerce.number().int().positive() }).parse(req.params);
      return catalog(ctx(req), "GET", `/skills/${params.id}/versions/${params.version}`, SkillDetail);
    });
    routes.delete("/skills/:id", async req => {
      z.object({}).strict().parse(req.query);
      return catalog(ctx(req), "DELETE", "/skills/" + IdentityId.parse((req.params as { id: string }).id), SkillSummary, SkillRevision.parse(req.body));
    });
    routes.post("/skills/:id/restore", async req => {
      z.object({}).strict().parse(req.query);
      return catalog(ctx(req), "POST", "/skills/" + IdentityId.parse((req.params as { id: string }).id) + "/restore", SkillSummary, SkillRevision.parse(req.body));
    });
    routes.post("/studio/agents", async req => {
      if (!ctx(req).actor.roles.includes("tenant-admin")) throw new ApiError(403, "FORBIDDEN");
      return catalog(ctx(req), "POST", "/studio/agents", AgentDefinition, StudioPublish.parse(req.body));
    });
    routes.get("/definitions/:id/versions/:version", async req => {
      const params = z.object({ id: IdentityId, version: z.coerce.number().int().positive() }).parse(req.params);
      return catalog(ctx(req), "GET", "/definitions/" + params.id + "/versions/" + params.version, AgentDefinition);
    });
    routes.post("/sessions", async (req, reply) => {
      const body = CreateSession.parse(req.body);
      const key = IdempotencyKey.parse(req.headers["idempotency-key"]);
      return reply.code(201).send(await options.chat(ctx(req), "POST", "/sessions", Session, body, key));
    });
    routes.post("/sessions/start", { bodyLimit: MODEL_OUTPUT_MAX_JSON_BYTES }, async (req, reply) => {
      z.object({}).strict().parse(req.query);
      const body = StartConversation.parse(req.body), key = IdempotencyKey.parse(req.headers["idempotency-key"]);
      return reply.code(202).send(await options.chat(ctx(req), "POST", "/sessions/start", StartedConversation, body, key));
    });
    routes.get("/sessions", async req => {
      const page = SessionListQuery.parse(req.query);
      return options.chat(ctx(req), "GET", "/sessions" + pageQuery({ limit: page.limit, after: page.after }) + (page.projectId ? "&projectId=" + page.projectId : ""), SessionPage);
    });
    routes.get("/sessions/:sessionId", async req =>
      options.chat(ctx(req), "GET", sessionPath(req.params), Session));
    routes.patch("/sessions/:sessionId", async req => {
      z.object({}).strict().parse(req.query);
      return options.chat(ctx(req), "PATCH", sessionPath(req.params), Session, UpdateSession.parse(req.body));
    });
    routes.get("/sessions/:sessionId/upgrade", async req =>
      options.chat(ctx(req), "GET", sessionPath(req.params) + "/upgrade", SessionUpgrade));
    routes.get("/sessions/:sessionId/history", async req =>
      options.chat(ctx(req), "GET", sessionPath(req.params) + "/history" + pageQuery(req.query), MessagePage));
    routes.post("/sessions/:sessionId/messages", { bodyLimit: MODEL_OUTPUT_MAX_JSON_BYTES }, async (req, reply) => {
      const body = SendMessage.parse(req.body);
      const key = IdempotencyKey.parse(req.headers["idempotency-key"]);
      return reply.code(202).send(await options.chat(ctx(req), "POST", sessionPath(req.params) + "/messages", Message, body, key));
    });
    routes.post("/sessions/:sessionId/subscription", async req =>
      options.chat(ctx(req), "POST", sessionPath(req.params) + "/subscription", Subscription));
  }, { prefix: "/api/v1" });
  return app;
}
