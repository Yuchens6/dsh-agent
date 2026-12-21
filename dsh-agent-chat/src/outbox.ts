import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { PublicEvent } from "@dsh-agent/contracts";
import type { Sql } from "./database.js";

export type PublishEvent = (subject: string, event: PublicEvent) => Promise<void>;
type Entry = { event_id: string; subject: string; envelope: PublicEvent };

// One implicit transaction per statement. The locked head is the fence for
// the entire session, including records appended while the broker is slow.
const claimSql = `
  WITH head AS (
    SELECT o.event_id
    FROM chat.conversation_outbox o
    WHERE o.published_at IS NULL
      AND (o.claim_until IS NULL OR o.claim_until <= statement_timestamp())
      AND (o.retry_after IS NULL OR o.retry_after <= statement_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM chat.conversation_outbox earlier
        WHERE earlier.session_id=o.session_id AND earlier.published_at IS NULL
          AND earlier.sequence < o.sequence
      )
    ORDER BY o.sequence LIMIT 1 FOR UPDATE OF o SKIP LOCKED
  ), claimed AS (
    UPDATE chat.conversation_outbox o
    SET claim_id=$1, claim_until=clock_timestamp()+interval '30 seconds'
    FROM head WHERE o.event_id=head.event_id
    RETURNING o.session_id
  )
  SELECT e.event_id, e.subject, e.envelope
  FROM claimed JOIN chat.conversation_outbox e USING (session_id)
  WHERE e.published_at IS NULL ORDER BY e.sequence LIMIT 50`;

// Confirm only the contiguous acknowledged prefix. On error the failed
// record becomes the new head. A superseded claimant cannot change any row.
const confirmSql = `
  WITH owned AS (
    SELECT session_id FROM chat.conversation_outbox
    WHERE event_id=$1 AND claim_id=$2 AND claim_until > clock_timestamp()
      AND published_at IS NULL FOR UPDATE
  )
  UPDATE chat.conversation_outbox o
  SET claim_id=NULL, claim_until=NULL,
      published_at=CASE WHEN o.event_id=$4 THEN NULL ELSE statement_timestamp() END,
      publish_attempts=publish_attempts+1,
      retry_after=CASE WHEN o.event_id=$4 AND publish_attempts>0
        THEN statement_timestamp()+interval '100 milliseconds' * power(2,least(publish_attempts,8)) END
  FROM owned WHERE o.session_id=owned.session_id AND o.published_at IS NULL
    AND (o.event_id=ANY($3::uuid[]) OR o.event_id=$4)
  RETURNING o.event_id`;

export async function publishConversationBatch(db: Sql, publish: PublishEvent): Promise<number> {
  const claim = randomUUID();
  const started = performance.now();
  const { rows } = await db.query<Entry>(claimSql, [claim]);
  const head = rows[0];
  if (!head) return 0;
  const confirmed: string[] = [];
  let failed: { id: string; error: unknown } | undefined;
  for (const item of rows) {
    // Leave time for a final broker timeout and the fenced confirmation.
    if (performance.now() - started >= 20_000) break;
    try {
      await publish(item.subject, item.envelope);
      confirmed.push(item.event_id);
    } catch (error) {
      failed = { id: item.event_id, error };
      break;
    }
  }
  if (!confirmed.length && !failed) return 0;
  const result = await db.query(confirmSql, [head.event_id, claim, confirmed, failed?.id ?? null]);
  if (result.rows.length !== confirmed.length + Number(Boolean(failed))) {
    throw new Error("Chat outbox lease lost");
  }
  if (failed) throw failed.error;
  return confirmed.length;
}
