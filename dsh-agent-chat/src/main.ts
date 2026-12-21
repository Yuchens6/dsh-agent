import { eventSubject } from "@dsh-agent/contracts";
import { brokerOptions } from "@dsh-agent/contracts";
import { maintainEvents } from "@dsh-agent/database";
import { connect } from "@nats-io/transport-node";
import { flushTelemetry, observed } from "@dsh-agent/observability";
import { assertDistinctKeyrings } from "@dsh-agent/contracts";
import { jetstream } from "@nats-io/jetstream";
import { z } from "zod";
import { postgres } from "./database.js";
import { ChatRepository } from "./repository.js";
import { createChatApp } from "./app.js";
import { serviceVerifier, executionVerifier, capabilitySigner } from "./auth.js";
import { bindingResolver, projectWorkspaceResolver, upgradeResolver } from "./binding-client.js";
import { auditClient } from "./audit.js";
import { backgroundWorkers } from "./background.js";
import { AttachmentRetentionEnv } from "./attachment-retention.js";
import { NativeAttachments } from "./attachments.js";
import { queueBackpressureGuard } from "./backpressure.js";

import { pressureEnv, brokerPressure } from "./broker-pressure.js";
import { monitorBroker } from "./broker-monitor.js";

const env = z.object({
  EVENT_PARTITIONED: z.enum(["true", "false"]).default("false"),
  ...pressureEnv.shape,
  ...AttachmentRetentionEnv.shape,
  DATABASE_URL: z.string().min(1),
  API_CHAT_SECRET: z.string().min(1),
  DSH_ATTACHMENT_ROOT: z.string().min(1).optional(),
  CHAT_CAPABILITY_SECRET: z.string().min(1),
  NATS_URL: z.string().min(1),
  NATS_TOKEN: z.string().min(1),
  PORT: z.coerce.number().int().default(8080),
  HOST: z.enum(["127.0.0.1", "0.0.0.0"]).default("0.0.0.0"),
  WORKSPACE_URL: z.url(),
  CATALOG_URL: z.url(),
  CHAT_WORKSPACE_SECRET: z.string().min(1),
  CHAT_CATALOG_SECRET: z.string().min(1),
  RUN_CONTROL_CHAT_SECRET: z.string().min(1),
  AUDIT_URL: z.url(),
  CHAT_AUDIT_SECRET: z.string().min(1),
  CHAT_METRICS_SECRET: z.string().min(32),
  CHAT_MESSAGES_PER_MINUTE: z.coerce.number().int().min(1).max(1000000).default(120),
  CHAT_PENDING_PER_USER: z.coerce.number().int().min(1).max(1000000).default(1000),
  CHAT_PENDING_PER_SESSION: z.coerce.number().int().min(1).max(1000000).default(100),
  CHAT_PUBLISH_WORKERS: z.coerce.number().int().min(1).max(8).default(2),
  RUN_REQUEST_SHARDS: z.coerce.number().int().min(1).max(256).default(1),
  RUN_CONTROL_URL: z.url(),
  RUN_CONTROL_CAPACITY_URL: z.url().optional(),
  CHAT_RUN_CONTROL_CAPACITY_SECRET: z.string().min(1).optional(),
  CHAT_MAX_QUEUED_GLOBAL: z.coerce.number().int().min(1).max(1_000_000).default(2000),
  CHAT_MAX_QUEUED_TENANT: z.coerce.number().int().min(1).max(1_000_000).default(500),
  CHAT_BACKPRESSURE_FAIL_CLOSED: z.enum(["true", "false"]).default("false"),
}).parse(process.env);

assertDistinctKeyrings([
  env.RUN_CONTROL_CHAT_SECRET,
  env.API_CHAT_SECRET,
  env.CHAT_AUDIT_SECRET,
  env.CHAT_METRICS_SECRET,
  env.CHAT_CAPABILITY_SECRET,
  env.CHAT_WORKSPACE_SECRET,
  env.CHAT_CATALOG_SECRET,
  ...(env.CHAT_RUN_CONTROL_CAPACITY_SECRET ? [env.CHAT_RUN_CONTROL_CAPACITY_SECRET] : []),
]);

const guard = brokerPressure(env);
const { db, backgroundDb, close, snapshot } = postgres(env.DATABASE_URL);
const nc = await connect(brokerOptions(env.NATS_URL, env.NATS_TOKEN));
const js = jetstream(nc, { timeout: 3000 });

const checkQueueBackpressure =
  env.RUN_CONTROL_CAPACITY_URL && env.CHAT_RUN_CONTROL_CAPACITY_SECRET
    ? queueBackpressureGuard({
        runControlUrl: env.RUN_CONTROL_CAPACITY_URL,
        secret: env.CHAT_RUN_CONTROL_CAPACITY_SECRET,
        maxQueuedGlobal: env.CHAT_MAX_QUEUED_GLOBAL,
        maxQueuedTenant: env.CHAT_MAX_QUEUED_TENANT,
        failClosed: env.CHAT_BACKPRESSURE_FAIL_CLOSED === "true",
      })
    : undefined;

const repository = new ChatRepository(
  db,
  bindingResolver({
    workspaceUrl: env.WORKSPACE_URL,
    workspaceSecret: env.CHAT_WORKSPACE_SECRET,
    catalogUrl: env.CATALOG_URL,
    catalogSecret: env.CHAT_CATALOG_SECRET,
  }),
  {
    messagesPerMinute: env.CHAT_MESSAGES_PER_MINUTE,
    pendingPerUser: env.CHAT_PENDING_PER_USER,
    pendingPerSession: env.CHAT_PENDING_PER_SESSION,
  },
  projectWorkspaceResolver(env.WORKSPACE_URL, env.CHAT_WORKSPACE_SECRET),
  {
    runRequestShards: env.RUN_REQUEST_SHARDS,
    backgroundDb,
    checkQueueBackpressure,
    checkBroker: guard.check,
    upgrades: upgradeResolver({ catalogUrl: env.CATALOG_URL, catalogSecret: env.CHAT_CATALOG_SECRET,
      runControlUrl: env.RUN_CONTROL_URL,
      runControlSecret: env.RUN_CONTROL_CHAT_SECRET }),
  },
);

const attachments = env.DSH_ATTACHMENT_ROOT
  ? new NativeAttachments(db, env.DSH_ATTACHMENT_ROOT, undefined, env)
  : undefined;

const app = createChatApp({
  repository,
  authenticate: serviceVerifier(env.API_CHAT_SECRET),
  attachments,
  metrics: {
    secret: env.CHAT_METRICS_SECRET,
    snapshot: async () => ({ ...(await repository.metrics()), ...snapshot(), ...guard.metrics() }),
  },
  authenticateExecution: executionVerifier(env.RUN_CONTROL_CHAT_SECRET),
  signCapability: capabilitySigner(env.CHAT_CAPABILITY_SECRET),
  logger: true,
  ready: async () => {
    const migrated = await db.query("SELECT version FROM chat.schema_migrations WHERE version=12");
    if (!migrated.rows.length) throw new Error("Database migration is missing");
    // Keep reads, projections and idempotent replays routable during an outage.
    // The local guard owns new-work admission once monitoring is enabled.
    if (!guard.enabled) {
      if (nc.isClosed()) throw new Error();
      await nc.flush();
    }
  },
});

let stopping = false;
const stopped = new AbortController();
const monitor = monitorBroker(nc, backgroundDb, guard, stopped.signal,
  () => app.log.warn("Broker pressure probe unavailable"));
const retention = maintainEvents(backgroundDb, "chat", stopped.signal, () => app.log.warn("Event cleanup deferred"));
const attachmentCleaner = attachments
  ? backgroundWorkers(
      1,
      stopped.signal,
      async () => {
        await attachments.cleanupExpired();
        return false;
      },
      () => app.log.warn("Attachment cleanup failed; retry scheduled"),
      env.DSH_ATTACHMENT_CLEANUP_INTERVAL_SECONDS * 1000,
    )
  : Promise.resolve();
const deliverAudit = auditClient(env.AUDIT_URL, env.CHAT_AUDIT_SECRET);
const auditPublisher = backgroundWorkers(
  1,
  stopped.signal,
  async () => (await repository.publishAuditBatch(deliverAudit)) !== "idle",
  () => app.log.warn("Audit transaction failed; durable retry retained"),
);
// 失败不标记已发送；下一轮重新发布，消息标识支持 JetStream 去重。
const publisher = backgroundWorkers(
  env.CHAT_PUBLISH_WORKERS,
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
  () => app.log.warn("Outbox publish failed; retry scheduled"),
  100,
);
await app.listen({ host: env.HOST, port: env.PORT, backlog: 1024 });
async function stop() {
  if (stopping) return;
  stopping = true;
  stopped.abort();
  await app.close();
  await retention;
  await Promise.all([publisher, auditPublisher, attachmentCleaner, monitor]);
  await nc.drain();
  await close();
  await flushTelemetry();
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
