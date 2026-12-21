import { instrumentHttp, requestLogging } from "@dsh-agent/observability";
import sharp from "sharp";
import { ImageReferences } from "@dsh-agent/contracts";
import { pptWorkflowService } from "./ppt-workflow.js";
import Fastify from "fastify";
import { registerMetrics, type MetricsOptions } from "./metrics.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ResourceId, FileQuery, DeleteFileQuery, FileListQuery, WriteTextFile, WorkspaceToolCall, ArtifactDownloadQuery, PresentationOperation, PresentationProgress, PresentationScope, UPLOAD_JSON_MAX_BYTES, type WorkspaceAuthorization } from "@dsh-agent/contracts";
import type { PresentationClient } from "./presentation.js";
import { FileChangeQuery, SessionFileQuery } from "@dsh-agent/contracts";
import { WorkspaceError } from "./errors.js";
import type { WorkspaceRepository } from "./repository.js";
import type { Caller } from "./auth.js";
import { registerSummaryApi } from "./summary-api.js";
import type { FileSummaries } from "./summaries.js";
import { pptCreator } from "./ppt.js";
import { coursewareBuilder } from "./html-courseware.js";
import { generatedImage } from "./generated-image.js";
export function createWorkspaceApp(options: {
  pptWorkflow?: {source:string;root:string;python:string;nodeModules?:string;attachmentRoot?:string};
  downloadConcurrency?: number;
  metrics?: MetricsOptions;
  summaries?: {queue:FileSummaries;secret:string};
  repository: WorkspaceRepository; authenticate: (header?: string) => Promise<Caller>;
  authorizeExecution?: (header: string | undefined, tool: WorkspaceAuthorization["tool"]) => Promise<WorkspaceAuthorization>;
  presentation?: PresentationClient;
  ready: () => Promise<void>; logger?: boolean;
}) {
  const app = Fastify({ logController: requestLogging(), bodyLimit: 512 * 1024, genReqId: () => randomUUID(),
    logger: options.logger ? { redact: ["req.headers.authorization", "req.headers.cookie"] } : false });
  instrumentHttp(app, "dsh-agent-workspace");
  const workflow=options.pptWorkflow?pptWorkflowService(options.pptWorkflow,options.repository):undefined;
  if(workflow)app.addHook("onClose",async()=>workflow.close());
  app.post("/execution/v1/ppt-workflow",{bodyLimit:UPLOAD_JSON_MAX_BYTES},async req=>{
    if(!options.authorizeExecution)throw new WorkspaceError(401,"UNAUTHENTICATED");
    const token=req.headers.authorization,scope=await options.authorizeExecution(token,"ppt.workflow");
    if(!workflow)throw new WorkspaceError(503,"DEPENDENCY_UNAVAILABLE");
    return workflow.exchange(req.body,scope,async()=>{
      const current=await options.authorizeExecution!(token,"ppt.workflow");
      if(JSON.stringify(current.actor)!==JSON.stringify(scope.actor)||current.sessionId!==scope.sessionId||current.workspaceId!==scope.workspaceId||current.runId!==scope.runId||current.leaseId!==scope.leaseId||current.attempt!==scope.attempt||current.workerId!==scope.workerId)throw new WorkspaceError(403,"FORBIDDEN");
    });
  });
  app.post("/execution/v1/image-references",async req=>{
    if(!options.authorizeExecution)throw new WorkspaceError(401,"UNAUTHENTICATED");
    const scope=await options.authorizeExecution(req.headers.authorization,"image.generate");
    const refs=ImageReferences.parse(req.body);
    const images=[];
    for(const ref of refs){const file=await options.repository.download(scope.actor,scope.workspaceId,ref.path,ref.version,"image/png");
      images.push(file.dataBase64);}
    await options.authorizeExecution(req.headers.authorization,"image.generate");
    return {images};
  });
  app.setErrorHandler((err, req, reply) => {
    const status = err instanceof WorkspaceError ? err.status : err instanceof z.ZodError ? 400 :
      err instanceof Error && "statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : 500;
    const code = err instanceof WorkspaceError ? err.code : status < 500 ? "INVALID_REQUEST" : "INTERNAL_ERROR";
    reply.code(status).send({ error: { code, message: code, requestId: req.id } });
  });
  app.addHook("onSend", async (req, reply) => { reply.header("cache-control", "no-store").header("x-request-id", req.id); });
  registerMetrics(app, options.metrics);
  if(options.summaries)registerSummaryApi(app,options.summaries.queue,options.summaries.secret);
  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health/ready", async (_req, reply) => {
    try { await options.ready(); return { status: "ok" }; }
    catch { return reply.code(503).send({ status: "unavailable" }); }
  });
  app.register(async routes => {
    const callers = new WeakMap<object, Caller>();
    routes.addHook("onRequest", async req => { callers.set(req, await options.authenticate(req.headers.authorization)); });
    const id = (params: unknown) => ResourceId.parse((params as { workspaceId: string }).workspaceId);
    const apiActor = (req: object) => {
      const caller = callers.get(req)!;
      if (caller.service !== "dsh-agent-api") throw new WorkspaceError(403, "FORBIDDEN");
      return caller.actor;
    };
    routes.post("/workspaces/ensure", async req => {
      z.object({}).strict().optional().parse(req.body);
      return options.repository.ensure(callers.get(req)!.actor);
    });
    routes.post("/workspaces/projects/:projectId/ensure", async req => {
      z.object({}).strict().optional().parse(req.body); z.object({}).strict().parse(req.query);
      const caller = callers.get(req)!;
      if (caller.service !== "dsh-agent-chat") throw new WorkspaceError(403, "FORBIDDEN");
      return options.repository.ensure(caller.actor, ResourceId.parse((req.params as { projectId: string }).projectId));
    });
    routes.get("/workspaces/:workspaceId", async req => options.repository.get(apiActor(req), id(req.params)));
    routes.get("/workspaces/:workspaceId/sessions/:sessionId/files",async req=>options.repository.sessionFiles(apiActor(req),id(req.params),
      ResourceId.parse((req.params as {sessionId:string}).sessionId),SessionFileQuery.parse(req.query)));
    routes.get("/workspaces/:workspaceId/changes",async req=>options.repository.changes(apiActor(req),id(req.params),FileChangeQuery.parse(req.query)));
    routes.get("/workspaces/:workspaceId/changes/:changeId",async req=>{
      z.object({}).strict().parse(req.query);
      return options.repository.diff(apiActor(req),id(req.params),ResourceId.parse((req.params as {changeId:string}).changeId));
    });
    routes.get("/workspaces/:workspaceId/files", async req =>
      options.repository.list(apiActor(req), id(req.params), FileListQuery.parse(req.query)));
    routes.get("/workspaces/:workspaceId/file", async req =>
      options.repository.read(apiActor(req), id(req.params), FileQuery.parse(req.query).path));
    let activeDownloads = 0;
    routes.get("/workspaces/:workspaceId/download", async (req, reply) => {
      const query = ArtifactDownloadQuery.parse(req.query);
      const actor = apiActor(req), workspaceId = id(req.params);
      if (activeDownloads >= (options.downloadConcurrency ?? 32)) throw new WorkspaceError(503,"DEPENDENCY_UNAVAILABLE");
      activeDownloads++;
      const controller = new AbortController();
      const release = () => {
        if (controller.signal.aborted) return;
        activeDownloads--;
        controller.abort();
      };
      reply.raw.once("close", release);
      reply.raw.once("finish", release);
      if (req.headers.accept !== "application/octet-stream")
        return options.repository.download(actor, workspaceId, query.path, query.version);
      const { file, body } = await options.repository.openDownload(actor, workspaceId, query.path, query.version, controller.signal);
      controller.signal.addEventListener("abort", () => body.destroy(), { once: true });
      return reply.type("application/octet-stream").header("content-length", file.sizeBytes)
        .header("x-artifact-info", Buffer.from(JSON.stringify(file)).toString("base64url")).send(body);
    });
    routes.put("/workspaces/:workspaceId/file", { bodyLimit: UPLOAD_JSON_MAX_BYTES }, async req => {
      z.object({}).strict().parse(req.query);
      return options.repository.write(apiActor(req), id(req.params), WriteTextFile.parse(req.body));
    });
    routes.delete("/workspaces/:workspaceId/file", async req => {
      const query = DeleteFileQuery.parse(req.query);
      return options.repository.delete(apiActor(req), id(req.params), query.path, query.expectedVersion);
    });
  }, { prefix: "/internal/v1" });
  app.post("/execution/v1/presentation", async req => {
    if (!options.authorizeExecution) throw new WorkspaceError(401,"UNAUTHENTICATED");
    z.object({}).strict().parse(req.query);
    const operation = PresentationOperation.parse(req.body);
    const authorized = await options.authorizeExecution(req.headers.authorization,"presentation.export");
    const scope = PresentationScope.parse({workspaceId:authorized.workspaceId,runId:authorized.runId,attempt:authorized.attempt,leaseId:authorized.leaseId});
    const runScope = JSON.stringify(scope);
    const guard = async () => {
      const current = await options.authorizeExecution!(req.headers.authorization,"presentation.export");
      if (current.actor.uid!==authorized.actor.uid || current.actor.tenantId!==authorized.actor.tenantId ||
        current.workerId!==authorized.workerId || current.sessionId!==authorized.sessionId || current.workspaceId!==scope.workspaceId || current.runId!==scope.runId ||
        current.attempt!==scope.attempt || current.leaseId!==scope.leaseId || current.tool!=="presentation.export") throw new WorkspaceError(403,"FORBIDDEN");
    };
    const success = (jobId:string,file:unknown) => PresentationProgress.parse({state:"succeeded",jobId,
      result:{file,quality:"unreviewed-draft",warning:"PRESENTATION_NOT_VISUALLY_REVIEWED"}});
    if (operation.action === "poll") {
      const receipt = await options.repository.exportReceipt(authorized.actor,scope.workspaceId,operation.jobId,runScope);
      if (receipt) { await guard(); return success(operation.jobId,receipt); }
    }
    if (!options.presentation) throw new WorkspaceError(503,"DEPENDENCY_UNAVAILABLE");
    let status;
    if (operation.action === "start") {
      const html:string[]=[];
      for (const slide of operation.input.slides) {
        if (!slide.path.endsWith(".html")) throw new WorkspaceError(400,"INVALID_REQUEST");
        const file = await options.repository.read(authorized.actor,scope.workspaceId,slide.path,guard);
        if (file.version!==slide.version) throw new WorkspaceError(409,"VERSION_CONFLICT");
        html.push(file.content);
      }
      await guard();
      status = await options.presentation.start({scope,input:operation.input,html});
    } else {
      status = await options.presentation.poll({scope,jobId:operation.jobId});
      if (status.jobId!==operation.jobId) throw new WorkspaceError(503,"DEPENDENCY_UNAVAILABLE");
    }
    await guard();
    if (status.state==="failed") throw new WorkspaceError(503,"DEPENDENCY_UNAVAILABLE");
    if (status.state!=="ready") return PresentationProgress.parse(status);
    const file = await options.repository.writePresentation(authorized.actor,scope.workspaceId,status.input.outputPath,
      status.input.expectedVersion,Buffer.from(status.dataBase64,"base64"),status.jobId,runScope,guard,authorized);
    return success(status.jobId,file);
  });
  const createPpt=pptCreator(options.repository);
  const buildCourseware=coursewareBuilder(options.repository);
  app.post("/execution/v1/image", {bodyLimit: 12 * 1024 * 1024}, async req => {
    const authorize = options.authorizeExecution;
    if (!authorize) throw new WorkspaceError(401, "UNAUTHENTICATED");
    const token = req.headers.authorization;
    const scope = await authorize(token, "image.generate");
    return generatedImage(options.repository, req.body, scope, async () => {
      const current = await authorize(token, "image.generate");
      if (current.runId !== scope.runId || current.workspaceId !== scope.workspaceId ||
          current.actor.uid !== scope.actor.uid || current.actor.tenantId !== scope.actor.tenantId ||
          current.leaseId !== scope.leaseId || current.attempt !== scope.attempt || current.sessionId !== scope.sessionId ||
          current.workerId !== scope.workerId) throw new WorkspaceError(403, "FORBIDDEN");
    });
  });
  app.post("/execution/v1/tools", {bodyLimit:UPLOAD_JSON_MAX_BYTES}, async (req,reply) => {
    if (!options.authorizeExecution) throw new WorkspaceError(401, "UNAUTHENTICATED");
    z.object({}).strict().parse(req.query);
    const call = WorkspaceToolCall.parse(req.body);
    const scope = await options.authorizeExecution(req.headers.authorization, call.tool);
    const guard = async () => {
      const current = await options.authorizeExecution!(req.headers.authorization, call.tool);
      if (current.workspaceId !== scope.workspaceId || current.actor.uid !== scope.actor.uid ||
        current.actor.tenantId !== scope.actor.tenantId || current.sessionId !== scope.sessionId || current.runId !== scope.runId ||
        current.leaseId !== scope.leaseId || current.attempt !== scope.attempt || current.workerId !== scope.workerId || current.tool !== call.tool) {
        throw new WorkspaceError(403, "FORBIDDEN");
      }
    };
    switch (call.tool) {
      case "ppt.workflow": throw new WorkspaceError(400,"INVALID_REQUEST"); // Use the long-running exchange endpoint.
      case "image.inspect": {
        const file = await options.repository.download(scope.actor, scope.workspaceId, call.arguments.path, call.arguments.version, "image/png");
        const image=sharp(Buffer.from(file.dataBase64,"base64"),{limitInputPixels:16_777_216});
        const {width,height}=await image.metadata();
        const preview=await image.resize({width:896,height:896,fit:"inside",withoutEnlargement:true})
          .flatten({background:"white"}).jpeg({quality:78}).toBuffer();
        await guard();
        return {width,height,jpeg:preview.toString("base64")};
      }
      case "presentation.create": {
        const stopped=new AbortController();
        const disconnected=()=>{if(!reply.raw.writableEnded)stopped.abort();};
        reply.raw.once("close",disconnected);
        try{return {tool:call.tool,result:await createPpt(call.arguments,scope,guard,AbortSignal.any([stopped.signal,AbortSignal.timeout(12_000)]))};}
        finally{reply.raw.removeListener("close",disconnected);}
      }
      case "courseware.build": {
        const stopped=new AbortController();
        const disconnected=()=>{if(!reply.raw.writableEnded)stopped.abort();};
        reply.raw.once("close",disconnected);
        try{return {tool:call.tool,result:await buildCourseware(call.arguments,scope,guard,AbortSignal.any([stopped.signal,AbortSignal.timeout(12_000)]))};}
        finally{reply.raw.removeListener("close",disconnected);}
      }
      case "workspace.list": return { tool: call.tool, result: await options.repository.list(scope.actor, scope.workspaceId, call.arguments, guard) };
      case "workspace.read": return { tool: call.tool, result: await options.repository.read(scope.actor, scope.workspaceId, call.arguments.path, guard) };
      case "workspace.write": return { tool: call.tool, result: await options.repository.write(scope.actor, scope.workspaceId, call.arguments, guard,scope) };
    }
  });
  return app;
}
