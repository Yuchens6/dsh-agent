import { createHash } from "node:crypto";

export const RUN_REQUEST_SUBJECT = "agent.commands.run.requested.v1";
export const RUN_REQUEST_SUBJECT_WILDCARD = "agent.commands.run.requested.v1.*";
export const MAX_RUN_REQUEST_SHARDS = 256;

const SHARD_SUBJECT_PATTERN = /^agent\.commands\.run\.requested\.v1\.s(\d+)$/;

/**
 * Computes a deterministic shard index in [0, shardCount) for a session ID.
 * Keeps all messages for the same session pinned to the same NATS shard.
 */
export function sessionShard(sessionId: string, shardCount: number): number {
  if (!Number.isInteger(shardCount) || shardCount < 1 || shardCount > MAX_RUN_REQUEST_SHARDS) {
    throw new Error("Invalid run request shard count");
  }
  if (shardCount === 1) return 0;
  const digest = createHash("sha256").update(sessionId).digest();
  return digest.readUInt32BE(0) % shardCount;
}

/**
 * Resolves the NATS subject for a run request.
 * When shardCount === 1, preserves the legacy single-subject format for backwards compatibility.
 */
export function runRequestSubject(sessionId: string, shardCount = 1): string {
  if (shardCount === 1) return RUN_REQUEST_SUBJECT;
  return `${RUN_REQUEST_SUBJECT}.s${sessionShard(sessionId, shardCount)}`;
}

/**
 * Returns the NATS filter subject for a specific shard consumer.
 */
export function runRequestShardSubject(shard: number, shardCount: number): string {
  if (!Number.isInteger(shardCount) || shardCount < 1 || shardCount > MAX_RUN_REQUEST_SHARDS) {
    throw new Error("Invalid run request shard count");
  }
  if (!Number.isInteger(shard) || shard < 0 || shard >= shardCount) {
    throw new Error("Shard index out of range");
  }
  return shardCount === 1 ? RUN_REQUEST_SUBJECT : `${RUN_REQUEST_SUBJECT}.s${shard}`;
}

/**
 * Validates that a NATS subject is either the legacy run request subject or a valid shard subject.
 */
export function isRunRequestSubject(subject: string): boolean {
  if (subject === RUN_REQUEST_SUBJECT) return true;
  const match = SHARD_SUBJECT_PATTERN.exec(subject);
  if (!match) return false;
  const shard = Number(match[1]);
  return Number.isInteger(shard) && shard >= 0 && shard < MAX_RUN_REQUEST_SHARDS;
}

/**
 * Parses a shard assignment spec such as "all", "0-7", or "0,2,4-6".
 */
export function parseShardList(spec: string, totalShards: number): number[] {
  if (!Number.isInteger(totalShards) || totalShards < 1 || totalShards > MAX_RUN_REQUEST_SHARDS) {
    throw new Error("Invalid total shard count");
  }
  const trimmed = spec.trim();
  if (!trimmed || trimmed === "all") {
    return Array.from({ length: totalShards }, (_, index) => index);
  }
  const shards = new Set<number>();
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (!token) throw new Error("Empty shard token");
    const range = /^(\d+)-(\d+)$/.exec(token);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start > end || end >= totalShards) throw new Error(`Shard range out of bounds: ${token}`);
      for (let i = start; i <= end; i++) shards.add(i);
      continue;
    }
    if (!/^\d+$/.test(token)) throw new Error(`Invalid shard token: ${token}`);
    const value = Number(token);
    if (value >= totalShards) throw new Error(`Shard out of bounds: ${token}`);
    shards.add(value);
  }
  return [...shards].sort((a, b) => a - b);
}

// Stable partitioning for the high-frequency, non-durable preview channel.
export const previewShard = (sessionId: string) => sessionShard(sessionId, 64);
export const previewSubject = (sessionId: string) => "agent.preview.s" + previewShard(sessionId);

// The same 64 logical shards drive Web routing, transient previews and
// durable delivery. Commands retain their independent subject scheme.
export function eventSubject(subject: string, sessionId: string, partitioned: boolean) {
  return partitioned && subject.startsWith("agent.events.")
    ? subject + ".s" + previewShard(sessionId) : subject;
}

export function streamPartition(index = 0, count = 1) {
  if (!Number.isInteger(count) || count < 1 || count > 64 || !Number.isInteger(index) || index < 0 || index >= count)
    throw new Error("Invalid stream partition");
  const owns = (sessionId: string) => previewShard(sessionId) % count === index;
  const filters = ["agent.events.*.*.*"];
  for (let shard = index; shard < 64; shard += count) filters.push("agent.events.*.*.*.s" + shard);
  return { owns, filters: count === 1 ? undefined : filters };
}
