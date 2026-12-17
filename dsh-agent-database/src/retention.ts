import type { Sql } from "./index.js";
import { setTimeout as sleep } from "node:timers/promises";

// Only terminal, delivered data. Never touch command submissions, settlement,
// inbox deduplication, or unpublished rows. Workers skip each other's batches.
const statements = {
  chat: [
    "DELETE FROM chat.conversation_outbox WHERE sequence IN (" +
    "SELECT sequence FROM chat.conversation_outbox WHERE published_at < now()-$1::int*interval '1 day' " +
    "AND subject LIKE 'agent.events.%' ORDER BY published_at LIMIT 500 FOR UPDATE SKIP LOCKED)",
  ],
  run_control: [
    "DELETE FROM run_control.outbox WHERE sequence IN (" +
    "SELECT o.sequence FROM run_control.outbox o JOIN run_control.runs r ON r.id=o.run_id " +
    "WHERE o.published_at < now()-$1::int*interval '1 day' AND r.state IN ('succeeded','failed','canceled') " +
    "ORDER BY o.published_at LIMIT 500 FOR UPDATE OF o SKIP LOCKED)",
    "DELETE FROM run_control.progress_receipts WHERE (run_id,attempt,sequence) IN (" +
    "SELECT p.run_id,p.attempt,p.sequence FROM run_control.progress_receipts p JOIN run_control.runs r ON r.id=p.run_id " +
    "WHERE r.state IN ('succeeded','failed','canceled') AND r.updated_at < now()-$1::int*interval '1 day' " +
    "LIMIT 500 FOR UPDATE OF p SKIP LOCKED)",
  ],
};

export async function pruneEvents(db: Sql, schema: keyof typeof statements, days: number) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650) throw new Error("Invalid event retention");
  for (const statement of statements[schema]) await db.query(statement, [days]);
}

export async function maintainEvents(db: Sql, schema: keyof typeof statements, signal: AbortSignal, warn: () => void) {
  const days = Number(process.env.EVENT_RETENTION_DAYS ?? 0);
  if (days === 0) return;
  while (!signal.aborted) {
    await sleep(30000 + Math.random() * 5000, undefined, { signal }).catch(() => {});
    if (!signal.aborted) await pruneEvents(db, schema, days).catch(warn);
  }
}
