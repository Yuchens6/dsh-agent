import { createHmac } from "node:crypto";

// Only forward settings consumed by the target service. This is also the
// allowlist for overrides in .local/native/.env.
const fields = {
  api: ["API_CHAT_CONCURRENCY", "API_MAX_IN_FLIGHT"],
  chat: ["EVENT_PARTITIONED", "CHAT_BROKER_GUARD", "CHAT_BROKER_STOP_PERCENT", "CHAT_BROKER_RESUME_PERCENT",
    "CHAT_BROKER_MAX_AGE_SECONDS", "CHAT_OUTBOX_MAX_AGE_SECONDS", "CHAT_BROKER_STALE_SECONDS",
    "RUN_REQUEST_SHARDS", "CHAT_PUBLISH_WORKERS", "EVENT_RETENTION_DAYS"],
  "run-control": ["EVENT_PARTITIONED", "RUN_STANDARD_RESERVE", "RUN_MAX_ACTIVE", "RUN_USER_ACTIVE", "RUN_TENANT_ACTIVE", "RUN_DELIVERY_WORKERS",
    "RUN_HEAVY_DEFINITIONS", "RUN_CONSUMER_SHARD_COUNT", "RUN_CONSUMER_SHARDS", "RUN_CONSUMER_MAX_ACK_PENDING", "EVENT_RETENTION_DAYS"],
  "runtime-dsh": ["RUNTIME_POOL", "IMAGE_CONCURRENCY", "PRESENTATION_CONCURRENCY", "WORKSPACE_CONCURRENCY", "RUNTIME_CONCURRENCY", "RUNTIME_HOT_SESSIONS", "RUNTIME_SESSION_IDLE_SECONDS",
    "RUNTIME_SESSION_MAX_RSS_MB", "LIVE_PREVIEW", "MODEL_GLOBAL_CONCURRENCY", "MODEL_LOCAL_CONCURRENCY", "MODEL_RPM",
    "MODEL_TPM", "MODEL_TOKEN_RESERVATION", "MODEL_LIMIT_NAMESPACE", "MODEL_LIMIT_REDIS_URL"],
  stream: ["STREAM_MAX_CONNECTIONS", "STREAM_NODE_INDEX", "STREAM_NODE_COUNT"],
  workspace: ["WORKSPACE_DOWNLOAD_CONCURRENCY"],
  web: ["STREAM_URLS", "WEB_SESSION_REDIS_URL"],
};

export function nativeBroker(native, secrets) {
  if (native.NATS_URL && !native.NATS_TOKEN) throw new Error("External NATS requires a separate NATS_TOKEN");
  return native.NATS_URL
    ? { NATS_URL: native.NATS_URL, NATS_TOKEN: native.NATS_TOKEN }
    : { NATS_URL: "nats://127.0.0.1:4222", NATS_TOKEN: secrets.NATS_TOKEN };
}

export function throughput(name, env, native, cache, secrets) {
  const broker = nativeBroker(native, secrets);
  if (["stream", "chat", "run-control"].includes(name)) Object.assign(env, broker);
  if (name === "workspace" && native.RUNTIME_WORKSPACE_SUMMARY_SECRET) {
    env.RUNTIME_WORKSPACE_SUMMARY_SECRET = native.RUNTIME_WORKSPACE_SUMMARY_SECRET;
    env.SUMMARY_NATS_URL = broker.NATS_URL;
    env.SUMMARY_NATS_TOKEN = broker.NATS_TOKEN;
  }
  if (name === "runtime-dsh" && native.SCHEDULER_WAKE !== "false") {
    env.SCHEDULER_NATS_URL = broker.NATS_URL;
    env.SCHEDULER_NATS_TOKEN = broker.NATS_TOKEN;
  }
  if (name === "stream" || name === "run-control") {
    const url = native.PREVIEW_REDIS_URL ?? native.DB_CACHE_REDIS_URL ?? cache.DB_CACHE_REDIS_URL;
    if (url) {
      env.PREVIEW_REDIS_URL = url;
      env.PREVIEW_ENCRYPTION_KEY = native.PREVIEW_ENCRYPTION_KEY ??
        createHmac("sha256", secrets.NATS_TOKEN).update("native-live-v2").digest("hex");
    }
  }
  for (const key of fields[name] ?? []) if (native[key] !== undefined) env[key] = native[key];
  if (name === "runtime-dsh" && !native.RUNTIME_HOT_SESSIONS) {
    env.RUNTIME_HOT_SESSIONS = String(Math.max(4, Number(env.RUNTIME_CONCURRENCY)));
  }
}
