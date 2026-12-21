import { summaryNotices } from "./summary-notices.js";
import { z } from "zod";
import { flushTelemetry } from "@dsh-agent/observability";
import { cacheMetrics } from "@dsh-agent/database";
import { postgres } from "./database.js";
import { openStorage } from "./config.js";
import { WorkspaceRepository } from "./repository.js";
import { createWorkspaceApp } from "./app.js";
import { serviceVerifier } from "./auth.js";
import { executionAuthorizer } from "./execution-auth.js";
import { auditClient } from "./audit.js";
import { presentationClient } from "./presentation.js";
import { FileSummaries } from "./summaries.js";
const env = z.object({
  WORKSPACE_DOWNLOAD_CONCURRENCY: z.coerce.number().int().positive().max(10000).default(32),
  WORKSPACE_STORAGE_QUOTA_BYTES:z.coerce.number().int().positive().default(16 * 1024 * 1024),
  DATABASE_URL: z.string().min(1), API_WORKSPACE_SECRET: z.string().min(32),
  CHAT_WORKSPACE_SECRET: z.string().min(32), PORT: z.coerce.number().int().default(8080),
  HOST: z.enum(["127.0.0.1", "0.0.0.0"]).default("0.0.0.0"),
  RUN_CONTROL_WORKSPACE_SECRET: z.string().min(32), WORKSPACE_RUN_CONTROL_SECRET: z.string().min(32), RUN_CONTROL_URL: z.url(),
  AUDIT_URL: z.url(), WORKSPACE_AUDIT_SECRET: z.string().min(32), WORKSPACE_METRICS_SECRET: z.string().min(32),
  PRESENTATION_URL: z.url().optional(), WORKSPACE_PRESENTATION_SECRET: z.string().min(32).optional(),
  RUNTIME_WORKSPACE_SUMMARY_SECRET: z.string().min(32).optional(),
}).parse(process.env);
if (Boolean(env.PRESENTATION_URL)!==Boolean(env.WORKSPACE_PRESENTATION_SECRET)) throw new Error("Presentation URL and secret must be configured together");
if (env.WORKSPACE_PRESENTATION_SECRET && [env.API_WORKSPACE_SECRET,env.CHAT_WORKSPACE_SECRET,env.RUN_CONTROL_WORKSPACE_SECRET,env.WORKSPACE_RUN_CONTROL_SECRET,env.WORKSPACE_AUDIT_SECRET,env.WORKSPACE_METRICS_SECRET].includes(env.WORKSPACE_PRESENTATION_SECRET)) throw new Error("Distinct presentation secret required");
if (new Set([env.API_WORKSPACE_SECRET, env.CHAT_WORKSPACE_SECRET, env.RUN_CONTROL_WORKSPACE_SECRET, env.WORKSPACE_RUN_CONTROL_SECRET,
  env.WORKSPACE_AUDIT_SECRET, env.WORKSPACE_METRICS_SECRET]).size !== 6) {
  throw new Error("Distinct service secrets required");
}
const { db, close } = postgres(env.DATABASE_URL);
const notices = env.RUNTIME_WORKSPACE_SUMMARY_SECRET ? await summaryNotices(db).catch(() => undefined) : undefined;
const storage = openStorage();
const repository = new WorkspaceRepository(db, storage, {fileBytes:null, files:1024, workspaceBytes:env.WORKSPACE_STORAGE_QUOTA_BYTES, stagingBytes:env.WORKSPACE_STORAGE_QUOTA_BYTES});
if(env.RUNTIME_WORKSPACE_SUMMARY_SECRET && [env.API_WORKSPACE_SECRET,env.CHAT_WORKSPACE_SECRET,env.RUN_CONTROL_WORKSPACE_SECRET,env.WORKSPACE_RUN_CONTROL_SECRET,env.WORKSPACE_AUDIT_SECRET,env.WORKSPACE_METRICS_SECRET,env.WORKSPACE_PRESENTATION_SECRET].includes(env.RUNTIME_WORKSPACE_SUMMARY_SECRET))throw new Error("Distinct summary secret required");
const app = createWorkspaceApp({
  downloadConcurrency: env.WORKSPACE_DOWNLOAD_CONCURRENCY,
  pptWorkflow:process.env.PPT_WORKFLOW_SOURCE&&process.env.PPT_WORKFLOW_ROOT&&process.env.PPT_WORKFLOW_PYTHON?{
    source:process.env.PPT_WORKFLOW_SOURCE,root:process.env.PPT_WORKFLOW_ROOT,python:process.env.PPT_WORKFLOW_PYTHON,nodeModules:process.env.PPT_WORKFLOW_NODE_MODULES,attachmentRoot:process.env.DSH_ATTACHMENT_ROOT,
  }:undefined,
  summaries:env.RUNTIME_WORKSPACE_SUMMARY_SECRET?{queue:new FileSummaries(db,storage,notices?.changed),secret:env.RUNTIME_WORKSPACE_SUMMARY_SECRET}:undefined,
  repository, metrics: { secret: env.WORKSPACE_METRICS_SECRET, snapshot: async () => ({ ...await repository.metrics(), ...cacheMetrics(db) }) },
  presentation: env.PRESENTATION_URL ? presentationClient(env.PRESENTATION_URL,env.WORKSPACE_PRESENTATION_SECRET!) : undefined,
  authenticate: serviceVerifier({ api: env.API_WORKSPACE_SECRET, chat: env.CHAT_WORKSPACE_SECRET }), logger: true,
  authorizeExecution: executionAuthorizer({ capabilitySecret: env.RUN_CONTROL_WORKSPACE_SECRET,
    serviceSecret: env.WORKSPACE_RUN_CONTROL_SECRET, runControlUrl: env.RUN_CONTROL_URL }),
  ready: async () => {
    const result = await db.query("SELECT version FROM workspace.schema_migrations WHERE version=10");
    if (!result.rows.length) throw new Error("Missing migration");
    await storage.ready();
  },
});
await app.listen({ host: env.HOST, port: env.PORT });
let stopping = false;
const deliverAudit = auditClient(env.AUDIT_URL, env.WORKSPACE_AUDIT_SECRET);
const auditPublisher = (async () => {
  while (!stopping) {
    try { if (await repository.publishAuditBatch(deliverAudit) !== "idle") continue; }
    catch { app.log.warn("Audit transaction failed; durable retry retained"); }
    if (!stopping) await new Promise(resolve => setTimeout(resolve, 500));
  }
})();
async function stop() { if (stopping) return; stopping = true; await app.close(); await auditPublisher; storage.close(); await notices?.close(); await close(); await flushTelemetry(); }
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
