import { observed } from "@dsh-agent/observability";
import {
  isRunRequestSubject,
  RUN_REQUEST_SUBJECT,
  runRequestShardSubject,
} from "@dsh-agent/contracts";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  jetstreamManager,
  jetstream,
  AckPolicy,
  DeliverPolicy,
  RetentionPolicy,
  DiscardPolicy,
} from "@nats-io/jetstream";
import { ZodError } from "zod";
import { RunError, type RunRepository } from "./repository.js";

export const requestStream = "DSH_RUN_REQUESTS";
export const requestSubject = RUN_REQUEST_SUBJECT;
export const consumerName = "run-control-v1";

export interface RequestConsumerOptions {
  /** Durable consumer name override (defaults to run-control-v1 or run-control-v1-s<N>). */
  durableName?: string;
  /** Filter subject (defaults to legacy subject or shard subject). */
  filterSubject?: string;
  /** Maximum unacknowledged messages in flight per consumer (1..256). */
  maxAckPending?: number;
}

export interface ShardedConsumerOptions {
  /** Total shard count configured across the cluster (e.g. 16 or 32). */
  shardCount: number;
  /** Subset of shard indices assigned to this replica (e.g. [0,1,2,3]). */
  shards: number[];
  /** Maximum in-flight unacknowledged messages per shard consumer. */
  maxAckPending: number;
  /** Also open the legacy single-subject consumer to drain pre-sharding messages. */
  includeLegacy?: boolean;
}

function validateMaxAckPending(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 256) {
    throw new Error("Invalid maxAckPending: expected integer in 1..256");
  }
  return value;
}

/**
 * Opens a durable JetStream pull consumer for run requests.
 * Backwards-compatible: calling openRequestConsumer(nc) with no options preserves
 * the legacy consumer name, subject, and safe defaults while allowing callers to
 * enable concurrent consumption via maxAckPending > 1 or per-shard subjects.
 */
export async function openRequestConsumer(
  nc: NatsConnection,
  options: RequestConsumerOptions = {},
) {
  const durable = options.durableName ?? consumerName;
  const filterSubject = options.filterSubject ?? requestSubject;
  const maxAckPending = validateMaxAckPending(options.maxAckPending ?? 1);
  if (!isRunRequestSubject(filterSubject)) {
    throw new Error(`Invalid run request filter subject: ${filterSubject}`);
  }

  const manager = await jetstreamManager(nc, { timeout: 3000 });
  const stream = await manager.streams.info(requestStream);
  if (
    stream.config.retention !== RetentionPolicy.Workqueue ||
    stream.config.discard !== DiscardPolicy.New ||
    stream.config.max_age !== 0
  ) {
    throw new Error("Run request stream must retain unacknowledged requests without expiry");
  }

  let info;
  try {
    info = await manager.consumers.info(requestStream, durable);
    if (
      info.config.ack_policy !== AckPolicy.Explicit ||
      info.config.max_deliver !== -1 ||
      info.config.filter_subject !== filterSubject
    ) {
      throw new Error("Unexpected run consumer configuration");
    }
    if (info.config.max_ack_pending !== maxAckPending) {
      info = await manager.consumers.update(requestStream, durable, {
        ...info.config,
        max_ack_pending: maxAckPending,
      });
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === 10014)) throw error;
    info = await manager.consumers.add(requestStream, {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      filter_subject: filterSubject,
      max_ack_pending: maxAckPending,
      ack_wait: 30_000_000_000,
      max_deliver: -1,
    });
  }

  if (
    info.config.ack_policy !== AckPolicy.Explicit ||
    info.config.max_ack_pending !== maxAckPending ||
    info.config.max_deliver !== -1 ||
    info.config.filter_subject !== filterSubject
  ) {
    throw new Error("Unexpected run consumer configuration");
  }

  const consumer = await jetstream(nc).consumers.get(requestStream, durable);
  return consumer.consume({ max_messages: maxAckPending });
}

/**
 * Opens one durable pull consumer per assigned shard (plus optional legacy drainer).
 */
export async function openShardedConsumers(
  nc: NatsConnection,
  options: ShardedConsumerOptions,
) {
  const handles: Array<{
    label: string;
    messages: Awaited<ReturnType<typeof openRequestConsumer>>;
  }> = [];

  try {
    if (options.shardCount === 1) {
      const messages = await openRequestConsumer(nc, {
        durableName: consumerName,
        filterSubject: requestSubject,
        maxAckPending: options.maxAckPending,
      });
      handles.push({ label: "legacy", messages });
      return handles;
    }

    if (options.includeLegacy) {
      const legacy = await openRequestConsumer(nc, {
        durableName: consumerName,
        filterSubject: requestSubject,
        maxAckPending: options.maxAckPending,
      });
      handles.push({ label: "legacy", messages: legacy });
    }

    for (const shard of options.shards) {
      const filterSubject = runRequestShardSubject(shard, options.shardCount);
      const durableName = `${consumerName}-s${shard}`;
      const messages = await openRequestConsumer(nc, {
        durableName,
        filterSubject,
        maxAckPending: options.maxAckPending,
      });
      handles.push({ label: `s${shard}`, messages });
    }
    return handles;
  } catch (error) {
    for (const handle of handles) {
      void handle.messages.close().catch(() => undefined);
    }
    throw error;
  }
}

export interface RequestDelivery {
  seq: number;
  subject: string;
  json(): unknown;
  ack(): void;
  nak(delay: number): void;
}

export async function processRequest(repository: RunRepository, message: RequestDelivery) {
  let input: unknown;
  try {
    input = message.json();
  } catch {
    await repository.reject(message.seq, "INVALID_REQUEST");
    message.ack();
    return;
  }
  try {
    if (!isRunRequestSubject(message.subject)) throw new RunError(400, "INVALID_REQUEST");
    const parent =
      input && typeof input === "object" && "traceparent" in input && typeof input.traceparent === "string"
        ? input.traceparent
        : undefined;
    await observed("queue.consume", () => repository.accept(input), { "messaging.system": "nats" }, parent);
  } catch (error) {
    if (error instanceof ZodError || (error instanceof RunError && [400, 409].includes(error.status))) {
      await repository.reject(
        message.seq,
        error instanceof RunError && error.status === 409 ? "IDEMPOTENCY_CONFLICT" : "INVALID_REQUEST",
      );
      message.ack();
      return;
    }
    message.nak(5000);
    throw error;
  }
  // 数据库事务成功后才确认；确认丢失会重投，由消息标识和事件标识双重去重。
  message.ack();
}

function extractSessionKey(message: RequestDelivery): string | undefined {
  try {
    const raw = message.json();
    if (raw && typeof raw === "object" && "sessionId" in raw && typeof raw.sessionId === "string") {
      return raw.sessionId;
    }
  } catch {
    // Malformed payloads are handled in processRequest without session ordering.
  }
  return undefined;
}

/**
 * Processes an async stream of NATS deliveries with bounded concurrency while preserving
 * strict per-session FIFO ordering across concurrent in-flight DB transactions.
 */
export async function consumeWithSessionOrder(
  messages: AsyncIterable<RequestDelivery>,
  concurrency: number,
  handler: (message: RequestDelivery) => Promise<void>,
  onError: (error: unknown) => void,
  shouldStop: () => boolean = () => false,
): Promise<void> {
  const limit = validateMaxAckPending(concurrency);
  const inFlight = new Set<Promise<void>>();
  const sessionChains = new Map<string, Promise<void>>();

  for await (const message of messages) {
    if (shouldStop()) break;
    while (inFlight.size >= limit) {
      await Promise.race(inFlight);
      if (shouldStop()) break;
    }
    if (shouldStop()) break;

    const sessionKey = extractSessionKey(message);
    const previous = sessionKey ? sessionChains.get(sessionKey) : undefined;

    const run = (async () => {
      if (previous) await previous.catch(() => undefined);
      try {
        await handler(message);
      } catch (error) {
        onError(error);
      }
    })();

    let tracked: Promise<void>;
    tracked = run.finally(() => {
      inFlight.delete(tracked);
      if (sessionKey && sessionChains.get(sessionKey) === tracked) {
        sessionChains.delete(sessionKey);
      }
    });

    inFlight.add(tracked);
    if (sessionKey) sessionChains.set(sessionKey, tracked);
  }

  await Promise.allSettled(inFlight);
}
