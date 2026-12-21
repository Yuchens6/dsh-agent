import { ExecutionInput, type PublicEvent, type WorkerProgress } from "@dsh-agent/contracts";
import type { Sql } from "./database.js";
import { RunError } from "./repository.js";
import { activeStep, observeStep } from "./workflow.js";
import { observeSkill } from "./skill-calls.js";
import type { z } from "zod";

export async function recordProgress(tx: Sql, row: Record<string, unknown>, data: z.infer<typeof WorkerProgress>, digest: string,
  emit: (type: PublicEvent["eventType"], fields: Record<string, unknown>) => Promise<void>) {
  const id = row.id;
  // 即使重放也必须仍有有效执行权限，取消后不再接收进度。
  if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
  const previous = (await tx.query("SELECT request_hash FROM run_control.progress_receipts WHERE run_id=$1 AND attempt=$2 AND sequence=$3",
    [id, data.lease.attempt, data.sequence])).rows[0];
  if (previous) {
    if (previous.request_hash !== digest) throw new RunError(409, "IDEMPOTENCY_CONFLICT");
    return { recorded: true as const };
  }
  if (!row.execution_input || data.sequence !== Number(row.progress_sequence) + 1) throw new RunError(409, "INVALID_STATE");
  const input = ExecutionInput.parse(row.execution_input), report = data.report;
  const step = input.definition.workflow ? await activeStep(tx, row) : undefined;
  if (input.definition.workflow && !step && report.kind !== "workflow" &&
    !(report.kind === "warning" && ["KNOWLEDGE_SOURCES_FILTERED", "KNOWLEDGE_UNAVAILABLE"].includes(report.code))) throw new RunError(409, "INVALID_STATE");
  const meta = step ? { stepId: String(step.step_id) } : {};
  const bytes = report.kind === "text" ? Buffer.byteLength(report.text) : 0;
  if (Number(row.progress_bytes) + bytes > 32 * 1024 * 1024) throw new RunError(429, "QUOTA_EXCEEDED");
  if (report.kind === "files") {
    await emit("run.panel.changed.v1", { panel: "files" });
  } else if (report.kind === "warning") {
    const allowed = step ? input.definition.workflow!.steps.find(s => s.id === step.step_id)!.tools : input.definition.tools;
    if (!allowed.includes("knowledge.search")) throw new RunError(403, "FORBIDDEN");
    await emit("run.status.v1", { ...meta, phase: "warning", code: report.code });
  } else if (report.kind === "skill") {
    await observeSkill(tx,row,input,step?String(step.step_id):null,report);
    await emit("run.panel.changed.v1", { panel: "skills" });
  } else if (report.kind === "workflow") {
    await observeStep(tx, row, report);
    await emit("run.status.v1", { phase: "workflow", stepId: report.stepId, stepState: report.state });
  } else if (report.kind === "text") {
    const call = (await tx.query("SELECT final_report,step_id FROM run_control.model_calls WHERE run_id=$1 AND attempt=$2 AND call=$3",
      [id, data.lease.attempt, report.call])).rows[0];
    if (!call || call.final_report || (call.step_id ?? null) !== (step?.step_id ?? null)) throw new RunError(409, "INVALID_STATE");
    await emit("run.output.preview.v1", { ...meta, sequence: data.sequence, call: report.call, text: report.text });
  } else if (report.kind === "retry") {
    const call = (await tx.query("SELECT final_report,step_id FROM run_control.model_calls WHERE run_id=$1 AND attempt=$2 AND call=$3",
      [id, data.lease.attempt, report.call])).rows[0];
    const latest = (await tx.query("SELECT max(call) AS call FROM run_control.model_calls WHERE run_id=$1 AND attempt=$2",
      [id, data.lease.attempt])).rows[0];
    if (!call?.final_report || Number(latest?.call) !== report.call || report.call >= input.definition.execution.maxTurns ||
      (call.step_id ?? null) !== (step?.step_id ?? null)) throw new RunError(409, "INVALID_STATE");
    if (step) {
      const used = (await tx.query("SELECT count(*) AS count FROM run_control.model_calls WHERE run_id=$1 AND attempt=$2 AND step_id=$3",
        [id, data.lease.attempt, step.step_id])).rows[0]!;
      if (Number(used.count) >= input.definition.workflow!.steps.find(s => s.id === step.step_id)!.maxTurns) throw new RunError(409, "INVALID_STATE");
    }
    await emit("run.status.v1", { ...meta, phase: "retrying_model", call: report.call,
      retry: report.retry, maxRetries: report.maxRetries, delayMs: report.delayMs });
  } else {
    const allowed = step ? input.definition.workflow!.steps.find(s => s.id === step.step_id)!.tools : input.definition.tools;
      if (report.tool === "memory" ? !input.definition.memory?.enabled :
        report.tool === "skill" ? !input.definition.skills.length && !input.skillLibrary?.length :
        report.tool === "skill.resource" ? !input.skillLibrary?.some(skill => skill.resources.length) :
        report.tool === "attachment.read" ? !input.context.messages.some(m=>m.attachments?.some(a=>a.file)) : !allowed.includes(report.tool)) {
        throw new RunError(403, "FORBIDDEN");
      }
    await emit("run.status.v1", { ...meta, phase: "tool", tool: report.tool });
  }
  await tx.query("INSERT INTO run_control.progress_receipts(run_id,attempt,sequence,request_hash) VALUES($1,$2,$3,$4)",
    [id, data.lease.attempt, data.sequence, digest]);
  await tx.query("UPDATE run_control.runs SET progress_sequence=$2,progress_bytes=progress_bytes+$3 WHERE id=$1", [id, data.sequence, bytes]);
  return { recorded: true as const };
}
