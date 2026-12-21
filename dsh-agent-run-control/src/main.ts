import { eventSubject } from "@dsh-agent/contracts";
import { brokerOptions } from "@dsh-agent/contracts";
import { maintainEvents } from "@dsh-agent/database";
import { previewCache } from "@dsh-agent/database";
import { previewIngress } from "./preview.js";
import { z } from "zod";
import { flushTelemetry, observed } from "@dsh-agent/observability";
import { assertDistinctKeyrings, parseShardList } from "@dsh-agent/contracts";
import { connect } from "@nats-io/transport-node";
import { jetstream } from "@nats-io/jetstream";
import { postgres } from "./database.js";
import { RunRepository } from "./repository.js";
import { createRunControlApp } from "./app.js";
import { authenticators } from "./auth.js";
import { requestWorkers } from "./request-workers.js";
import { openRequestConsumer, processRequest } from "./consumer.js";
import { executionClient } from "./execution-client.js";
import { workspaceCapabilitySigner, workspaceServiceVerifier } from "./workspace-auth.js";
import { supportClient } from "./support-client.js";
import { backgroundWorkers } from "./background.js";
import { knowledgeCapabilitySigner, knowledgeServiceVerifier } from "./knowledge-auth.js";

const env = z.object({
  EVENT_PARTITIONED: z.enum(["true", "false"]).default("false"),
  DATABASE_URL: z.string().min(1),
  API_RUN_CONTROL_SECRET: z.string().min(1),
  RUNTIME_RUN_CONTROL_SECRET: z.string().min(1),
  NATS_URL: z.string().min(1),
  NATS_TOKEN: z.string().min(1),
  PORT: z.coerce.number().int().default(8080),
  HOST: z.enum(["127.0.0.1", "0.0.0.0"]).default("0.0.0.0"),
  RUN_LEASE_SECONDS: z.coerce.number().int().positive().default(30),
  RUN_SESSION_AFFINITY_SECONDS: z.coerce.number().int().min(10).max(600).default(30),
  RUN_TIMEOUT_SECONDS: z.coerce.number().int().positive().max(3600).default(120),
  RUN_STANDARD_RESERVE: z.coerce.number().int().nonnegative().default(0),
  RUN_MAX_ACTIVE: z.coerce.number().int().positive().max(100000).default(64),
  RUN_HEAVY_DEFINITIONS: z.string().default("ppt-workflow-agent,ppt-agent,presentation-draft-agent,html-courseware-agent"),
  CHAT_URL: z.url(),
  CATALOG_URL: z.url(),
  RUN_CONTROL_CHAT_SECRET: z.string().min(1),
  RUN_CONTROL_CATALOG_SECRET: z.string().min(1),
  RUN_CONTROL_WORKSPACE_SECRET: z.string().min(1),
  WORKSPACE_RUN_CONTROL_SECRET: z.string().min(1),
  QUOTA_URL: z.url(),
  AUDIT_URL: z.url(),
  RUN_CONTROL_QUOTA_SECRET: z.string().min(1),
  RUN_CONTROL_AUDIT_SECRET: z.string().min(1),
  RUN_CONTROL_METRICS_SECRET: z.string().min(32),
  CHAT_RUN_CONTROL_CAPACITY_SECRET: z.string().min(1).optional(),
  RUN_DELIVERY_WORKERS: z.coerce.number().int().min(1).max(8).default(2),
  RUN_USER_ACTIVE: z.coerce.number().int().min(1).max(1000).default(2),
  RUN_TENANT_ACTIVE: z.coerce.number().int().min(1).max(1000).default(32),
  RUN_AGING_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
  RUN_CONSUMER_SHARD_COUNT: z.coerce.number().int().min(1).max(256).default(1),
  RUN_CONSUMER_SHARDS: z.string().default("all"),
  RUN_CONSUMER_MAX_ACK_PENDING: z.coerce.number().int().min(1).max(256).default(32),
  RUN_CONSUMER_INCLUDE_LEGACY: z.enum(["true", "false"]).default("true"),
  RUN_CONTROL_KNOWLEDGE_SECRET: z.string().min(1).optional(),
  KNOWLEDGE_RUN_CONTROL_SECRET: z.string().min(1).optional(),
}).parse(process.env);

const knowledgeKeys = [env.RUN_CONTROL_KNOWLEDGE_SECRET, env.KNOWLEDGE_RUN_CONTROL_SECRET];
if (knowledgeKeys.some(Boolean) && !knowledgeKeys.every(Boolean)) {
  throw new Error("Both knowledge keys must be configured");
}
assertDistinctKeyrings([
  env.API_RUN_CONTROL_SECRET,
  env.RUNTIME_RUN_CONTROL_SECRET,
  env.RUN_CONTROL_CHAT_SECRET,
  env.RUN_CONTROL_CATALOG_SECRET,
  env.RUN_CONTROL_WORKSPACE_SECRET,
  env.WORKSPACE_RUN_CONTROL_SECRET,
  env.RUN_CONTROL_QUOTA_SECRET,
  env.RUN_CONTROL_AUDIT_SECRET,
  env.RUN_CONTROL_METRICS_SECRET,
  ...(env.CHAT_RUN_CONTROL_CAPACITY_SECRET ? [env.CHAT_RUN_CONTROL_CAPACITY_SECRET] : []),
  ...(env.RUN_CONTROL_KNOWLEDGE_SECRET ? [env.RUN_CONTROL_KNOWLEDGE_SECRET] : []),
  ...(env.KNOWLEDGE_RUN_CONTROL_SECRET ? [env.KNOWLEDGE_RUN_CONTROL_SECRET] : []),
]);

const assignedShards = parseShardList(env.RUN_CONSUMER_SHARDS, env.RUN_CONSUMER_SHARD_COUNT);
const { db, backgroundDb, close, snapshot } = postgres(env.DATABASE_URL);
const nc = await connect(brokerOptions(env.NATS_URL, env.NATS_TOKEN));
const js = jetstream(nc, { timeout: 3000 });
const repository = new RunRepository(
  db,
  { leaseSeconds: env.RUN_LEASE_SECONDS, timeoutSeconds: env.RUN_TIMEOUT_SECONDS, maxActive: env.RUN_MAX_ACTIVE, standardReserve: env.RUN_STANDARD_RESERVE },
  { userActive: env.RUN_USER_ACTIVE, tenantActive: env.RUN_TENANT_ACTIVE, agingSeconds: env.RUN_AGING_SECONDS },
  env.RUN_SESSION_AFFINITY_SECONDS,
  backgroundDb,
  new Set(env.RUN_HEAVY_DEFINITIONS.split(",").map(v => v.trim()).filter(Boolean)),
  (pool, owner) => nc.publish("agent.scheduler.ready." + (owner ? "worker." + owner : pool)),
);
const auth = authenticators(
  env.API_RUN_CONTROL_SECRET,
  env.RUNTIME_RUN_CONTROL_SECRET,
  env.CHAT_RUN_CONTROL_CAPACITY_SECRET,
  env.RUN_CONTROL_CHAT_SECRET,
);
const execution = executionClient({
  chatUrl: env.CHAT_URL,
  catalogUrl: env.CATALOG_URL,
  chatSecret: env.RUN_CONTROL_CHAT_SECRET,
  catalogSecret: env.RUN_CONTROL_CATALOG_SECRET,
});
const support = supportClient({
  quotaUrl: env.QUOTA_URL,
  auditUrl: env.AUDIT_URL,
  quotaSecret: env.RUN_CONTROL_QUOTA_SECRET,
  auditSecret: env.RUN_CONTROL_AUDIT_SECRET,
});

let stopping = false;
const stopped = new AbortController();
const retention = maintainEvents(backgroundDb, "run_control", stopped.signal, () => app.log.warn("Event cleanup deferred"));

const checkpoints = previewCache();
const app = createRunControlApp({
  preview: previewIngress(db, nc, checkpoints),
  repository,
  authenticateApi: auth.api,
  authenticateChat: auth.chat,
  authenticateWorker: auth.worker,
  authenticateCapacity: auth.capacity,
  logger: true,
  metrics: {
    secret: env.RUN_CONTROL_METRICS_SECRET,
    snapshot: async () => ({ ...(await repository.metrics()), ...snapshot() }),
  },
  resolveInput: execution.resolve,
  reserveQuota: support.reserve,
  signWorkspaceCapability: workspaceCapabilitySigner(env.RUN_CONTROL_WORKSPACE_SECRET),
  authenticateWorkspace: workspaceServiceVerifier(env.WORKSPACE_RUN_CONTROL_SECRET),
  ...(env.RUN_CONTROL_KNOWLEDGE_SECRET && env.KNOWLEDGE_RUN_CONTROL_SECRET
    ? {
        signKnowledgeCapability: knowledgeCapabilitySigner(env.RUN_CONTROL_KNOWLEDGE_SECRET),
        authenticateKnowledge: knowledgeServiceVerifier(env.KNOWLEDGE_RUN_CONTROL_SECRET),
      }
    : {}),
  ready: async () => {
    if (!consumers.ready() || nc.isClosed()) throw new Error("Consumer unavailable");
    const result = await db.query("SELECT version FROM run_control.schema_migrations WHERE version=14");
    if (!result.rows.length) throw new Error("Missing migration");
    await nc.flush();
  },
});

const consumers = requestWorkers({
  shardCount: env.RUN_CONSUMER_SHARD_COUNT,
  shards: assignedShards,
  maxAckPending: env.RUN_CONSUMER_MAX_ACK_PENDING,
  includeLegacy: env.RUN_CONSUMER_INCLUDE_LEGACY === "true",
}, stopped.signal,
  binding => openRequestConsumer(nc, binding),
  message => processRequest(repository, message),
  (shard, reason) => app.log.warn({ shard }, reason),
);

const supportTask = backgroundWorkers(
  env.RUN_DELIVERY_WORKERS,
  stopped.signal,
  async () => (await repository.supportBatch(support.deliver)) !== "idle",
  () => app.log.warn("Support delivery failed; durable retry retained"),
);
const projections = backgroundWorkers(
  env.RUN_DELIVERY_WORKERS,
  stopped.signal,
  async () => (await repository.projectBatch(execution.project)) !== "idle",
  () => app.log.warn("Assistant projection transaction failed; retry scheduled"),
);
const publisher = backgroundWorkers(
  1,
  stopped.signal,
  async () =>
    (await repository.publishBatch(async (subject, event) => {
      await observed(
        "queue.publish",
        () => js.publish(eventSubject(subject, event.sessionId, env.EVENT_PARTITIONED === "true"), JSON.stringify(event), { msgID: event.eventId }),
        { "messaging.system": "nats" },
        event.traceparent,
      );
    })) > 0,
  () => app.log.warn("Run event publish failed; retry scheduled"),
  100,
);
const sweeper = backgroundWorkers(
  1,
  stopped.signal,
  async () => {
    await repository.expireBatch();
    return false;
  },
  () => app.log.warn("Run lease sweep failed; retry scheduled"),
);

await app.listen({ host: env.HOST, port: env.PORT });
async function stop() {
  if (stopping) return;
  stopping = true;
  stopped.abort();
  await app.close();
  await retention;
  await Promise.all([consumers.done, projections, publisher, sweeper, supportTask]);
  checkpoints?.close();
  await nc.drain();
  await close();
  await flushTelemetry();
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
