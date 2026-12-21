import { toolLimits } from "./tool-limits.js";
import { ExecutionPool } from "@dsh-agent/contracts";
import { schedulerWake } from "./wake.js";
import { modelGate } from "./model-gate.js";
import { instrumentHttp, requestLogging } from "@dsh-agent/observability";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { mkdir, access } from "node:fs/promises";
import { constants } from "node:fs";
import { z } from "zod";
import { IdentityId } from "@dsh-agent/contracts";
import { runtimeClient, serviceOrigin } from "./client.js";
import { residentExecutor } from "./resident-executor.js";
import { maintainSessionAffinity } from "./session-affinity.js";
import { executeClaim } from "./worker.js";
import { runSlots } from "./slots.js";
import { ModelRetry } from "./retry.js";
import { discoverModelCatalog } from "./model-catalog.js";
import {loadVisualModel,visualRequest} from "@dsh-agent/ppt/visual-model";
import { imageProvider } from "./image-provider.js";
const env = z.object({
  RUNTIME_POOL: ExecutionPool.default("mixed"),
  SCHEDULER_NATS_URL: z.string().optional(),
  SCHEDULER_NATS_TOKEN: z.string().optional(),
  LIVE_PREVIEW: z.enum(["true","false"]).default("true"),
  RUNTIME_ENABLED: z.enum(["true", "false"]).default("false"),
  DSH_SESSION_ROOT:z.string().refine(isAbsolute,"DSH_SESSION_ROOT must be absolute").optional(),
  DSH_ATTACHMENT_ROOT:z.string().min(1).optional(),
  RUN_CONTROL_URL: z.url(), WORKSPACE_URL: z.url(), RUNTIME_RUN_CONTROL_SECRET: z.string().min(32),
  KNOWLEDGE_URL: z.url().optional(),
  WORKER_ID: IdentityId.default("runtime-" + randomUUID()), PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  HOST: z.enum(["127.0.0.1", "0.0.0.0"]).default("0.0.0.0"),
  DEEPSEEK_API_KEY: z.preprocess(value => value === "" ? undefined : value, z.string().min(1).max(4096).optional()),
  DEEPSEEK_BASE_URL: z.url().default("https://api.deepseek.com"),
  RUNTIME_MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(1000).default(100),
  RUNTIME_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  RUNTIME_HOT_SESSIONS:z.coerce.number().int().min(1).max(128).default(4),
  RUNTIME_SESSION_IDLE_SECONDS:z.coerce.number().int().min(1).max(86400).default(300),
  RUNTIME_SESSION_MAX_RSS_MB:z.coerce.number().int().min(64).max(4096).default(384),
  RUNTIME_MODEL_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  RUNTIME_MODEL_RETRY_INITIAL_MS: z.coerce.number().int().min(1).max(10_000).default(500),
  RUNTIME_MODEL_RETRY_MAX_MS: z.coerce.number().int().min(1).max(10_000).default(10_000),
}).parse(process.env);
const modelRetry = ModelRetry.parse({ maxRetries: env.RUNTIME_MODEL_MAX_RETRIES,
  initialDelayMs: env.RUNTIME_MODEL_RETRY_INITIAL_MS, maxDelayMs: env.RUNTIME_MODEL_RETRY_MAX_MS });
const base = serviceOrigin(env.DEEPSEEK_BASE_URL);
if (base.protocol !== "https:") throw new Error("Model endpoint requires HTTPS");
if (env.RUNTIME_ENABLED === "true" && !env.DEEPSEEK_API_KEY) throw new Error("Explicit model credentials required when runtime is enabled");
if (env.RUNTIME_ENABLED === "true") {
  if(env.RUNTIME_HOT_SESSIONS<env.RUNTIME_CONCURRENCY)throw new Error("Hot session capacity must cover runtime concurrency");
  if (!env.DSH_SESSION_ROOT) throw new Error("DSH_SESSION_ROOT is required: configure durable native session storage");
  await mkdir(env.DSH_SESSION_ROOT,{recursive:true});
  await access(env.DSH_SESSION_ROOT,constants.R_OK | constants.W_OK);
}
const visual = process.env.DSH_PPT_VISUAL_CONFIG ? await loadVisualModel(process.env.DSH_PPT_VISUAL_CONFIG).catch(() => {
  console.warn("PPT image review unavailable: check DSH_PPT_VISUAL_CONFIG");
  return undefined;
}) : undefined;
const app = Fastify({ logController: requestLogging(), logger: true });
instrumentHttp(app, "dsh-agent-runtime-dsh");
const client = runtimeClient({ pool: env.RUNTIME_POOL, livePreview: env.LIVE_PREVIEW === "true", runControlUrl: env.RUN_CONTROL_URL, workspaceUrl: env.WORKSPACE_URL,
  knowledgeUrl: env.KNOWLEDGE_URL,
  generateImage: imageProvider(process.env, undefined, usage => { app.log.info({ imageUsage: usage }, "Image generation usage recorded"); }),
  reviewImage: visual ? visualRequest(visual) : undefined,
  workerId: env.WORKER_ID, secret: env.RUNTIME_RUN_CONTROL_SECRET });
const modelCatalog = env.RUNTIME_ENABLED === "true" ? await discoverModelCatalog(env.DEEPSEEK_API_KEY!, base.href) : undefined;
const stop = new AbortController();
const healthy = Array.from({length:env.RUNTIME_CONCURRENCY},()=>true);
let affinityHealthy=env.RUNTIME_ENABLED!=="true";
app.get("/health/live", async () => ({ status: "ok" }));
app.get("/health/ready", async (_req, reply) => reply.code(affinityHealthy && healthy.every(Boolean) ? 200 : 503).send({ status: affinityHealthy && healthy.every(Boolean) ? "ok" : "unavailable", enabled: env.RUNTIME_ENABLED === "true", concurrency:env.RUNTIME_CONCURRENCY }));
await app.listen({ host: env.HOST, port: env.PORT });
const loop = (async () => {
  if (env.RUNTIME_ENABLED !== "true") { app.log.info("Runtime disabled; no tasks will be claimed"); return; }
  const gate = modelGate(env.RUNTIME_CONCURRENCY), toolLimit = toolLimits();
  const wake = env.SCHEDULER_NATS_URL && env.SCHEDULER_NATS_TOKEN
    ? await schedulerWake(env.SCHEDULER_NATS_URL, env.SCHEDULER_NATS_TOKEN, env.RUNTIME_POOL, env.WORKER_ID)
      .catch(() => { app.log.warn("Wake channel unavailable, using polling"); return undefined; })
    : undefined;
  const pool = residentExecutor({ apiKey: env.DEEPSEEK_API_KEY!, baseUrl: base.href, maxToolCalls: env.RUNTIME_MAX_TOOL_CALLS, modelRetry, modelCatalog,
    sessionRoot:env.DSH_SESSION_ROOT!,attachmentRoot:env.DSH_ATTACHMENT_ROOT,maxSessions:env.RUNTIME_HOT_SESSIONS,idleMs:env.RUNTIME_SESSION_IDLE_SECONDS*1000,maxRssBytes:env.RUNTIME_SESSION_MAX_RSS_MB*1024*1024 });
  const affinity=maintainSessionAffinity(client.renewSessions,pool,stop.signal,value=>{affinityHealthy=value;});
  try {
    await runSlots({
      concurrency: env.RUNTIME_CONCURRENCY,
      signal: stop.signal,
      claimDelay: gate.claimDelay,
      idleMs: wake ? 5000 : 1000,
      wait: wake ? (ms, signal) => wake.wait(affinityHealthy ? ms : 250, signal) : undefined,
      claim: signal => affinityHealthy ? client.claim(signal) : Promise.resolve(null),
      execute: (claim, signal) => executeClaim(client, claim, pool.execute, signal, {
        heartbeatMs: 5000, modelGate: gate, toolLimit, maxToolCalls: env.RUNTIME_MAX_TOOL_CALLS,
      }),
      health(slot, value) {
        healthy[slot] = value;
        if (!value) app.log.warn("Run acquisition failed; no execution retry performed");
      },
    });
  } finally {
    stop.abort();
    await affinity;
    await pool.close();
    await wake?.close();
    gate.close();
  }
})();
async function shutdown() { if (stop.signal.aborted) return; stop.abort(); await loop; await app.close(); }
process.once("SIGTERM", () => void shutdown()); process.once("SIGINT", () => void shutdown());
