import type { PublicEvent } from "@dsh-agent/contracts";
import type { Database } from "./database.js";

type Publish = (subject: string, event: PublicEvent) => Promise<void>;
type Entry = { event_id: string; subject: string; envelope: PublicEvent };

async function claim(db: Database) {
  return db.transaction(async tx => {
    const found = await tx.query<{ id: string }>(
      "SELECT r.id FROM run_control.runs r WHERE EXISTS " +
        "(SELECT 1 FROM run_control.outbox o WHERE o.run_id=r.id AND o.published_at IS NULL) " +
        "AND NOT EXISTS (SELECT 1 FROM run_control.result_projections p WHERE p.run_id=r.id AND p.projected_at IS NULL) " +
        "AND (r.outbox_locked_until IS NULL OR r.outbox_locked_until<=clock_timestamp()) " +
        "ORDER BY r.event_dispatch_at NULLS FIRST,r.enqueue_sequence FOR UPDATE OF r SKIP LOCKED LIMIT 1",
    );
    const id = found.rows[0]?.id;
    if (!id) return;
    // The selecting statement can have an older snapshot than the locked
    // run. Recheck both barriers under the row lock BEFORE setting a lease.
    const entries = await tx.query<Entry>(
      "SELECT event_id,subject,envelope FROM run_control.outbox WHERE run_id=$1 AND published_at IS NULL " +
      "AND NOT EXISTS (SELECT 1 FROM run_control.result_projections WHERE run_id=$1 AND projected_at IS NULL) " +
      "ORDER BY sequence LIMIT 50", [id]);
    if (!entries.rows.length) return;
    // Keep microseconds intact across the JS boundary for compare-and-release.
    const lease = await tx.query<{ fence: string }>(
      "UPDATE run_control.runs SET outbox_locked_until=clock_timestamp()+interval '30 seconds' " +
      "WHERE id=$1 RETURNING outbox_locked_until::text AS fence", [id]);
    return { id, entries: entries.rows, fence: lease.rows[0]!.fence };
  });
}

export async function publishRunBatch(db: Database, publish: Publish) {
  const started = performance.now();
  const batch = await claim(db);
  if (!batch) return 0;
  const ids: string[] = [];
  try {
    for (const entry of batch.entries) {
      if (performance.now() - started >= 20000) break;
      await publish(entry.subject, entry.envelope);
      ids.push(entry.event_id);
    }
  } finally {
    const confirmed = await db.query(
      "WITH owner AS (UPDATE run_control.runs SET outbox_locked_until=NULL,event_dispatch_at=clock_timestamp() " +
      "WHERE id=$1 AND outbox_locked_until=$2::timestamptz AND outbox_locked_until>clock_timestamp() RETURNING id), " +
      "sent AS (UPDATE run_control.outbox SET published_at=now() FROM owner WHERE run_id=owner.id " +
      "AND event_id=ANY($3::uuid[]) AND published_at IS NULL RETURNING event_id) " +
      "SELECT id,(SELECT count(*)::integer FROM sent) AS total FROM owner", [batch.id, batch.fence, ids]);
    if (confirmed.rows[0]?.total !== ids.length) throw new Error("Run outbox lease lost");
  }
  return ids.length;
}
