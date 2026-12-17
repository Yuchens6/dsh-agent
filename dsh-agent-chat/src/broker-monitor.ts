import { jetstreamManager, type StreamInfo } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import type { Sql } from "./database.js";
import { backgroundWorkers } from "./background.js";
import type { brokerPressure, BrokerSample } from "./broker-pressure.js";

function missing(info: StreamInfo) {
  const followers = info.cluster?.replicas?.filter(p => p.current && !p.offline).length ?? 0;
  return Math.max(0, info.config.num_replicas - 1 - followers);
}

export async function oldestOutbox(db: Sql) {
  const result = await db.query(
    "SELECT GREATEST(EXTRACT(EPOCH FROM clock_timestamp()-created_at),0) AS age " +
    "FROM chat.conversation_outbox WHERE published_at IS NULL ORDER BY created_at LIMIT 1",
  );
  return Number(result.rows[0]?.age ?? 0);
}

export function brokerSample(requests: StreamInfo, events: StreamInfo, outboxSeconds: number): BrokerSample {
  const { state, config } = requests;
  if (config.max_bytes <= 0) throw new Error("The request stream needs a finite byte limit");
  return {
    percent: 100 * state.bytes / config.max_bytes,
    messages: state.messages,
    oldestSeconds: state.messages ? Math.max(0, (Date.now() - Date.parse(state.first_ts)) / 1000) : 0,
    outboxSeconds,
    missingReplicas: missing(requests) + missing(events),
  };
}

export async function monitorBroker(nc: NatsConnection, db: Sql, guard: ReturnType<typeof brokerPressure>,
  signal: AbortSignal, warn: () => void) {
  if (!guard.enabled) return;
  let manager: Awaited<ReturnType<typeof jetstreamManager>> | undefined;
  let failing = false;
  await backgroundWorkers(1, signal, async () => {
    const startedAt = Date.now();
    manager ??= await jetstreamManager(nc, { timeout: 2000 });
    const [requests, events, age] = await Promise.all([
      manager.streams.info("DSH_RUN_REQUESTS"), manager.streams.info("DSH_EVENTS"), oldestOutbox(db),
    ]);
    guard.record(brokerSample(requests, events, age), startedAt);
    failing = false;
    return false;
  }, () => {
    guard.failed();
    if (!failing) warn();
    failing = true;
  }, 2000);
}
