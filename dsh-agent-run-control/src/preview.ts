import { randomUUID } from "node:crypto";
import { WorkerPreview, PublicEvent, previewSubject } from "@dsh-agent/contracts";
import type { Sql } from "./database.js";
import { RunError } from "./repository.js";

type Sink = { publish(subject: string, data: Buffer): void };
type Checkpoints = { save(scope: string, data: Buffer): Promise<void> };

// A single indexed, uncached read fences attempts, canceled workers and closed calls.
// Never accept routing/ownership fields from the runtime.
export function previewIngress(db: Sql, bus: Sink, cache?: Checkpoints) {
  return async (worker: string, id: string, body: unknown) => {
    const { lease, ...chunk } = WorkerPreview.parse(body);
    const row = (await db.query(
      "SELECT r.session_id,r.tenant_id,r.owner_uid,r.message_id,r.trace_id,c.step_id " +
      "FROM run_control.runs r JOIN run_control.model_calls c ON c.run_id=r.id AND c.attempt=r.attempt " +
      "WHERE r.id=$1 AND r.worker_id=$2 AND r.lease_id=$3 AND r.attempt=$4 AND c.call=$5 " +
      "AND r.state='running' AND r.lease_expires_at>clock_timestamp() AND r.deadline_at>clock_timestamp() " +
      "AND c.final_report IS NULL AND (c.step_id IS NULL OR EXISTS (" +
      "SELECT 1 FROM run_control.workflow_steps w WHERE w.run_id=r.id AND w.attempt=r.attempt " +
      "AND w.step_id=c.step_id AND w.state='running'))",
      [id, worker, lease.leaseId, lease.attempt, chunk.call])).rows[0];
    if (!row) throw new RunError(409, "LEASE_LOST");
    const event = PublicEvent.parse({
      eventId: randomUUID(), eventType: "run.output.preview.v2", occurredAt: new Date().toISOString(),
      producer: "dsh-agent-run-control", tenantId: row.tenant_id, ownerUid: row.owner_uid,
      sessionId: row.session_id, subjectId: id, traceId: row.trace_id,
      payload: { ...chunk, messageId: row.message_id, runId: id, attempt: lease.attempt, stepId: row.step_id ?? undefined },
    });
    const data = Buffer.from(JSON.stringify(event));
    bus.publish(previewSubject(event.sessionId), data);
    if (chunk.checkpoint && cache) {
      void cache.save([event.tenantId,event.ownerUid,event.sessionId].join("."), data).catch(() => {});
    }
    return { recorded: true };
  };
}
