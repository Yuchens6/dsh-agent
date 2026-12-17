import { brokerOptions } from "@dsh-agent/contracts";
import { randomUUID } from "node:crypto";
import { connect } from "@nats-io/transport-node";
import { previewSubject } from "@dsh-agent/contracts";
import type { Database } from "./database.js";

// Publish invalidation only. Summary text and paths stay behind the files API.
export async function summaryNotices(db: Database, env = process.env) {
  if (!env.SUMMARY_NATS_URL || !env.SUMMARY_NATS_TOKEN) return;
  const nc = await connect(brokerOptions(env.SUMMARY_NATS_URL, env.SUMMARY_NATS_TOKEN));
  return {
    async changed(workspace: string, path: string) {
      const { rows } = await db.query(
        "SELECT w.tenant_id,w.owner_uid,f.session_id FROM workspace.session_files f " +
        "JOIN workspace.workspaces w ON w.id=f.workspace_id WHERE f.workspace_id=$1 AND f.path=$2", [workspace,path]);
      for (const row of rows) {
        const sessionId = String(row.session_id);
        nc.publish(previewSubject(sessionId), JSON.stringify({
          eventType: "workspace.summary.changed.v1", eventId: randomUUID(), occurredAt: new Date().toISOString(),
          sessionId, subjectId: sessionId, tenantId: row.tenant_id, ownerUid: row.owner_uid,
          traceId: randomUUID(), producer: "dsh-agent-workspace", payload: {},
        }));
      }
    },
    close: () => nc.drain(),
  };
}
