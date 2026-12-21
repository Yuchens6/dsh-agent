import { setTimeout as pause } from "node:timers/promises";
import { StorageType, RetentionPolicy, DiscardPolicy } from "@nats-io/jetstream";

const defaults = {
  storage: StorageType.File,
  max_bytes: 1024 ** 3,
  duplicate_window: 120_000_000_000,
};
const streams = [
  {
    ...defaults, name: "DSH_EVENTS", subjects: ["agent.events.>"],
    retention: RetentionPolicy.Limits, discard: DiscardPolicy.Old,
    max_age: 24 * 60 * 60 * 1_000_000_000, max_msg_size: 131072,
  },
  {
    ...defaults, name: "DSH_RUN_REQUESTS",
    subjects: ["agent.commands.run.requested.v1", "agent.commands.run.requested.v1.*"],
    retention: RetentionPolicy.Workqueue, discard: DiscardPolicy.New,
    max_age: 0, max_msg_size: 8192,
  },
];

export function streamChange(spec, current, replicas) {
  if (!current) return { ...spec, num_replicas: replicas ?? 1 };
  if (current.storage !== spec.storage || current.retention !== spec.retention ||
      current.discard !== spec.discard || (spec.max_age === 0 && current.max_age !== 0) ||
      current.sealed || (current.max_msg_size > 0 && current.max_msg_size < spec.max_msg_size)) {
    throw new Error("Unsafe existing stream configuration: " + spec.name);
  }
  if (replicas && current.num_replicas > replicas) throw new Error("Refusing replica downgrade: " + spec.name);
  const subjects = [...new Set([...(current.subjects ?? []), ...spec.subjects])];
  const target = replicas ?? current.num_replicas;
  if (target === current.num_replicas && subjects.length === current.subjects?.length) return;
  return { ...current, subjects, num_replicas: target };
}

export function synchronized(info, replicas) {
  if (info.config.num_replicas !== replicas) return false;
  if (replicas === 1) return true;
  return peersReady(info, replicas);
}

function peersReady(info, replicas) {
  const peers = info.cluster?.replicas ?? [];
  return Boolean(info.cluster?.leader) && peers.length === replicas - 1 &&
    peers.every(peer => peer.current && !peer.offline && !peer.lag);
}

async function applyChange(manager, spec, current, change, deadline) {
  while (change) {
    try {
      if (current) await manager.streams.update(spec.name, change);
      else await manager.streams.add(change);
      return;
    } catch (error) {
      // A metadata leader may be available before the last storage peer.
      // Retry only explicit placement refusals, never ambiguous timeouts.
      if (change.num_replicas !== 3 || !/no suitable peers for placement.*peer offline/i.test(error.message) ||
          Date.now() + 500 >= deadline) throw error;
      await pause(500);
      if (current) current = (await manager.streams.info(spec.name)).config;
      change = streamChange(spec, current, 3);
    }
  }
}

async function waitForReplication(manager, name, target, deadline) {
  // A stream can report current before the old durable consumers have
  // finished moving. Include their ack state in the rollout barrier.
  let stable = 0;
  do {
    const stream = await manager.streams.info(name);
    let ready = synchronized(stream, target);
    if (target === 1 && ready) return;
    if (ready && name === "DSH_RUN_REQUESTS") {
      let seen = 0;
      for await (const consumer of manager.consumers.list(name)) {
        seen++;
        if (consumer.config.durable_name && !peersReady(consumer, target)) ready = false;
      }
      if (seen < stream.state.consumer_count) ready = false;
    }
    stable = ready ? stable + 1 : 0;
    if (stable >= 3) return;
    await pause(500);
  } while (Date.now() < deadline);
  throw new Error("Stream or durable replicas not synchronized: " + name);
}

export async function prepareStreams(manager, setting, timeoutMs = 60_000) {
  if (setting !== undefined && !["1", "3"].includes(setting)) throw new Error("NATS_REPLICAS must be 1 or 3");
  const replicas = setting ? Number(setting) : undefined;
  // Preflight both streams before making the first change. Never delete a
  // stream on partial failure. Re-running converges after a capacity repair.
  const changes = [];
  for (const spec of streams) {
    let current;
    try {
      current = (await manager.streams.info(spec.name)).config;
    } catch (error) {
      if (error.code !== 10059) throw error;
    }
    changes.push({ spec, current, change: streamChange(spec, current, replicas) });
  }
  for (const { spec, current, change } of changes) {
    const deadline = Date.now() + timeoutMs;
    await applyChange(manager, spec, current, change, deadline);
    const target = change?.num_replicas ?? current.num_replicas;
    await waitForReplication(manager, spec.name, target, deadline);
  }
}
