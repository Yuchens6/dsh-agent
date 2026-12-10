import { createHash } from "node:crypto";
import { traceparent } from "@dsh-agent/observability";
import { v7 as uuid } from "uuid";
import { RunRequest, FinishRun, ExecutionInput, WorkspaceAuthorizationRequest, type WorkspaceAuthorization, type WorkspaceCapability, type AssistantResult, type Run, type Principal, type RunLease, type ClaimedRun, type ErrorCode, type PublicEvent } from "@dsh-agent/contracts";
import type { Database, Sql } from "./database.js";
import { RunAuditRecord as AuditRecord, QuotaClose, ModelCallReport, ModelUsageEvent } from "@dsh-agent/contracts";
import { activeStep, observeStep, progress } from "./workflow.js";
import { KnowledgeAuthorizationRequest, WorkspaceRunReference, type KnowledgeAuthorization, type KnowledgeSourceAuthorization } from "@dsh-agent/contracts";
import { WorkerProgress } from "@dsh-agent/contracts";
import { observeSkill, skillPage } from "./skill-calls.js";
import { claimNextRun, extendRunSlot, releaseRunSlot, renewSessionOwnership } from "./scheduler.js";

const DELIVERY_LEASE_SECONDS = 30;

export class RunError extends Error {
  constructor(public status: number, public code: ErrorCode) { super(code); }
}
const iso = (value: unknown) => new Date(value as string).toISOString();
const view = (row: Record<string, unknown>): Run => ({
  id: String(row.id), sessionId: String(row.session_id), messageId: String(row.message_id),
  state: row.state as Run["state"], attempt: Number(row.attempt),
  output: row.output === null ? null : String(row.output), failureCode: row.failure_code as Run["failureCode"],
  createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
});
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export class RunRepository {
  private readonly bgDb: Database;
  constructor(
    private db: Database,
    private config = { leaseSeconds: 30, timeoutSeconds: 120, maxActive: 64 },
    private dispatch = { userActive: 2, tenantActive: 32, agingSeconds: 60 },
    private affinitySeconds = 0,
    backgroundDb?: Database,
  ) {
    this.bgDb = backgroundDb ?? db;
    if(!Number.isInteger(affinitySeconds) || affinitySeconds<0 || affinitySeconds>600 || affinitySeconds>0 && affinitySeconds<10)throw new Error("Invalid affinity lease");
    if (![config.leaseSeconds, config.timeoutSeconds, config.maxActive].every(v => Number.isSafeInteger(v) && v > 0) ||
      config.leaseSeconds > config.timeoutSeconds || config.timeoutSeconds > 3600 || config.maxActive > 1000) throw new Error("Invalid scheduler configuration");
    if (!Object.values(dispatch).every(v=>Number.isSafeInteger(v)&&v>0&&v<=3600)) throw new Error("Invalid dispatch limits");
  }
  async accept(input: unknown) {
    const request = RunRequest.parse(input);
    const parent=traceparent() ?? request.traceparent;
    if (request.subjectId !== request.payload.messageId) throw new RunError(400, "INVALID_REQUEST");
    return this.db.transaction(async tx => {
      const inserted = await tx.query("INSERT INTO run_control.runs(id,tenant_id,owner_uid,session_id,message_id,state,trace_id,trace_parent) " +
        "VALUES($1,$2,$3,$4,$5,'queued',$6,$7) ON CONFLICT(session_id,message_id) DO NOTHING RETURNING id",
        [uuid(), request.tenantId, request.ownerUid, request.sessionId, request.payload.messageId, request.traceId, parent ?? null]);
      const found = await tx.query("SELECT * FROM run_control.runs WHERE session_id=$1 AND message_id=$2 FOR UPDATE",
        [request.sessionId, request.payload.messageId]);
      const row = found.rows[0]!;
      if (row.tenant_id !== request.tenantId || row.owner_uid !== request.ownerUid) throw new RunError(409, "IDEMPOTENCY_CONFLICT");
      await tx.query("INSERT INTO run_control.inbox(event_id,run_id) VALUES($1,$2) ON CONFLICT(event_id) DO NOTHING", [request.eventId, row.id]);
      const inbox = await tx.query("SELECT run_id FROM run_control.inbox WHERE event_id=$1", [request.eventId]);
      if (inbox.rows[0]!.run_id !== row.id) throw new RunError(409, "IDEMPOTENCY_CONFLICT");
      if (inserted.rows.length) {
        await this.audit(tx, row, "run.accepted");
        await this.event(tx, row, "run.status.v1", undefined, { phase: "queued" });
      }
      return view(row);
    });
  }
  async reject(sequence: number, reason: "INVALID_REQUEST" | "IDEMPOTENCY_CONFLICT") {
    if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new Error("Invalid stream sequence");
    await this.db.query("INSERT INTO run_control.rejected_requests(stream_sequence,reason) VALUES($1,$2) " +
      "ON CONFLICT(stream_sequence) DO NOTHING", [sequence, reason]);
  }
  private async own(tx: Sql, actor: Principal, id: string, lock = false) {
    const result = await tx.query("SELECT * FROM run_control.runs WHERE id=$1 AND tenant_id=$2 AND owner_uid=$3" +
      (lock ? " FOR UPDATE" : ""), [id, actor.tenantId, actor.uid]);
    if (!result.rows[0]) throw new RunError(404, "NOT_FOUND");
    return result.rows[0];
  }
  async get(actor: Principal, id: string) { return view(await this.own(this.db, actor, id)); }
  async skillCalls(actor:Principal,id:string,query:{limit:number;after?:string}) {
    return this.db.transaction(async tx=>skillPage(tx,await this.own(tx,actor,id),query));
  }
  async workflowProgress(actor: Principal, id: string) {
    return this.db.transaction(async tx => progress(tx, await this.own(tx, actor, id)));
  }
  async list(actor: Principal, query: { limit: number; after?: string; sessionId?: string }) {
    const result = await this.db.query("SELECT * FROM run_control.runs WHERE tenant_id=$1 AND owner_uid=$2 " +
      "AND ($3::uuid IS NULL OR id<$3) AND ($4::uuid IS NULL OR session_id=$4) ORDER BY id DESC LIMIT $5",
      [actor.tenantId, actor.uid, query.after ?? null, query.sessionId ?? null, query.limit + 1]);
    return { items: result.rows.slice(0, query.limit).map(view), nextCursor: result.rows.length > query.limit ? String(result.rows[query.limit - 1]!.id) : null };
  }
  async claim(workerId: string): Promise<ClaimedRun | null> {
    return this.db.transaction(async tx => {
      const row = await claimNextRun(tx, workerId, this.config, this.dispatch, this.affinitySeconds);
      if (!row) return null;
      await this.audit(tx, row, "run.started");
      await this.event(tx, row, "run.status.v1", undefined, { phase: "preparing" });
      return {
        run: view(row),
        actor: { uid: String(row.owner_uid), tenantId: String(row.tenant_id), roles: [] },
        lease: { leaseId: String(row.lease_id), attempt: Number(row.attempt) },
        leaseExpiresAt: iso(row.lease_expires_at),
        deadlineAt: iso(row.deadline_at),
        ...(row.trace_parent ? { traceparent: String(row.trace_parent) } : {}),
      };
    });
  }
  async renewSessions(workerId: string, sessionIds: string[]) {
    if (!this.affinitySeconds) throw new RunError(503, "DEPENDENCY_UNAVAILABLE");
    return this.db.transaction(tx => renewSessionOwnership(tx, workerId, sessionIds, this.affinitySeconds));
  }
  private async leased(tx: Sql, workerId: string, id: string, lease: RunLease): Promise<Record<string, unknown>> {
    const result = await tx.query("SELECT * FROM run_control.runs WHERE id=$1 FOR UPDATE", [id]);
    const row = result.rows[0];
    if (!row || row.worker_id !== workerId || row.lease_id !== lease.leaseId || Number(row.attempt) !== lease.attempt) {
      throw new RunError(409, "LEASE_LOST");
    }
    // 行锁可能等待；取得锁之后重新读取实际时间，不能使用事务开始时固定的 now()。
    const validity = await tx.query("SELECT lease_expires_at>clock_timestamp() AND deadline_at>clock_timestamp() AS valid " +
      "FROM run_control.runs WHERE id=$1", [id]);
    return { ...row, lease_valid: validity.rows[0]!.valid };
  }
  async heartbeat(workerId: string, id: string, lease: RunLease) {
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, workerId, id, lease);
      if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
      const updated = await tx.query("UPDATE run_control.runs SET lease_expires_at=LEAST(deadline_at,clock_timestamp()+($2::integer * interval '1 second'))," +
        "updated_at=now() WHERE id=$1 AND lease_expires_at>clock_timestamp() AND deadline_at>clock_timestamp() RETURNING lease_expires_at", [id, this.config.leaseSeconds]);
      if (!updated.rows[0]) throw new RunError(409, "LEASE_LOST");
      await extendRunSlot(tx, id, updated.rows[0]!.lease_expires_at);
      return { leaseExpiresAt: iso(updated.rows[0]!.lease_expires_at) };
    });
  }
  async input(workerId: string, id: string, lease: RunLease,
    resolve: (actor: Principal, run: Run,mode?:"full"|"native") => Promise<ExecutionInput>,
    reserve?: (actor: Principal, input: ExecutionInput, deadlineAt: string) => Promise<void>,mode:"full"|"native"="full"): Promise<ExecutionInput> {
    const initial = await this.db.transaction(async tx => {
      const row = await this.leased(tx, workerId, id, lease);
      if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
      return row;
    });
    const saved=initial.execution_input?ExecutionInput.parse(initial.execution_input):undefined;
    if (saved && !(mode==="full" && saved.context.historyMode==="native")) return saved;
    // 外部服务调用不占用运行行锁；返回后重新授权，取消/租约到期优先于快照保存。
    const actor = { tenantId: String(initial.tenant_id), uid: String(initial.owner_uid), roles: [] };
    const input = ExecutionInput.parse(await resolve(actor, view(initial),mode));
    if (input.runId !== id || input.context.sessionId !== initial.session_id || input.context.messageId !== initial.message_id ||
      input.definition.id !== input.context.binding.agentDefinitionId || input.definition.version !== input.context.binding.agentDefinitionVersion ||
      input.context.messages.some(m => m.sessionId !== initial.session_id) ||
      input.context.messages.at(-1)!.id !== initial.message_id || input.context.messages.at(-1)!.role !== "user" ||
      input.context.truncated) throw new RunError(503, "DEPENDENCY_UNAVAILABLE");
    if(saved){
      if(input.context.historyMode==="native" || hash(input.context.binding)!==hash(saved.context.binding) ||
        hash(input.context.messages.at(-1))!==hash(saved.context.messages.at(-1)))throw new RunError(409,"INVALID_STATE");
      await this.db.transaction(async tx=>{const row=await this.leased(tx,workerId,id,lease);if(row.state!=="running" || row.lease_valid!==true)throw new RunError(409,"LEASE_LOST");});
      // History is a one-time migration payload; authorization/pricing snapshots remain frozen.
      return {...saved,context:input.context};
    }
    // 预留发生在模型输入交付之前；确认丢失可用同一运行标识幂等重传。
    await reserve?.(actor, input, iso(initial.deadline_at));
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, workerId, id, lease);
      if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
      if (row.execution_input) return ExecutionInput.parse(row.execution_input);
      await tx.query("UPDATE run_control.runs SET execution_input=$2 WHERE id=$1", [id, JSON.stringify(input)]);
      return input;
    });
  }
  async reportProgress(workerId: string, id: string, value: unknown) {
    const data = WorkerProgress.parse(value), digest = hash(data);
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, workerId, id, data.lease);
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
      if (report.kind === "warning") {
        const allowed = step ? input.definition.workflow!.steps.find(s => s.id === step.step_id)!.tools : input.definition.tools;
        if (!allowed.includes("knowledge.search")) throw new RunError(403, "FORBIDDEN");
        await this.event(tx, row, "run.status.v1", undefined, { ...meta, phase: "warning", code: report.code });
      } else if (report.kind === "skill") {
        await observeSkill(tx,row,input,step?String(step.step_id):null,report);
      } else if (report.kind === "workflow") {
        await observeStep(tx, row, report);
        await this.event(tx, row, "run.status.v1", undefined, { phase: "workflow", stepId: report.stepId, stepState: report.state });
      } else if (report.kind === "text") {
        const call = (await tx.query("SELECT final_report,step_id FROM run_control.model_calls WHERE run_id=$1 AND attempt=$2 AND call=$3",
          [id, data.lease.attempt, report.call])).rows[0];
        if (!call || call.final_report || (call.step_id ?? null) !== (step?.step_id ?? null)) throw new RunError(409, "INVALID_STATE");
        await this.event(tx, row, "run.output.preview.v1", undefined, { ...meta, sequence: data.sequence, call: report.call, text: report.text });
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
        await this.event(tx, row, "run.status.v1", undefined, { ...meta, phase: "retrying_model", call: report.call,
          retry: report.retry, maxRetries: report.maxRetries, delayMs: report.delayMs });
      } else {
        const allowed = step ? input.definition.workflow!.steps.find(s => s.id === step.step_id)!.tools : input.definition.tools;
          if (report.tool === "skill" ? !input.definition.skills.length && !input.skillLibrary?.length :
            report.tool === "skill.resource" ? !input.skillLibrary?.some(skill => skill.resources.length) :
            report.tool === "attachment.read" ? !input.context.messages.some(m=>m.attachments?.some(a=>a.file)) : !allowed.includes(report.tool)) {
            throw new RunError(403, "FORBIDDEN");
          }
        await this.event(tx, row, "run.status.v1", undefined, { ...meta, phase: "tool", tool: report.tool });
      }
      await tx.query("INSERT INTO run_control.progress_receipts(run_id,attempt,sequence,request_hash) VALUES($1,$2,$3,$4)",
        [id, data.lease.attempt, data.sequence, digest]);
      await tx.query("UPDATE run_control.runs SET progress_sequence=$2,progress_bytes=progress_bytes+$3 WHERE id=$1", [id, data.sequence, bytes]);
      return { recorded: true as const };
    });
  }
  private async event(tx: Sql, row: Record<string, unknown>, eventType: PublicEvent["eventType"], text?: string, extra?: Record<string, unknown>) {
    if (eventType === "run.completed.v1" || eventType === "run.failed.v1" || eventType === "run.canceled.v1") {
      await this.audit(tx, row, eventType.slice(0, -3) as AuditRecord["action"]);
      const calls = (await tx.query("SELECT count(*)::integer AS count FROM run_control.model_calls WHERE run_id=$1", [row.id])).rows[0]!;
      const payload = QuotaClose.parse({ runId: row.id, actor: { tenantId: row.tenant_id, uid: row.owner_uid, roles: [] }, expectedCalls: Number(calls.count) });
      // An expired worker is fenced by the lease checks. Keep the reporting grace period;
      // quota settlement still uses the durable model call count and late usage events.
      const closeFence = row.failure_code === "LEASE_EXPIRED" ? row.lease_expires_at : row.deadline_at;
      const delay = eventType === "run.completed.v1" ? new Date().toISOString() : new Date(Math.max(Date.now(), closeFence ? new Date(closeFence as string).getTime() + 60_000 : Date.now())).toISOString();
      await tx.query("INSERT INTO run_control.support_outbox(id,kind,payload,next_attempt_at) VALUES($1,'quota-close',$2,$3)", [uuid(), JSON.stringify(payload), delay]);
    }
    const envelope = { eventId: uuid(), occurredAt: new Date().toISOString(), producer: "dsh-agent-run-control",
      tenantId: row.tenant_id, ownerUid: row.owner_uid, sessionId: row.session_id, subjectId: row.id, traceId: row.trace_id,
      ...(row.trace_parent ? {traceparent:String(row.trace_parent)} : {}),
      eventType, payload: extra ? { runId: row.id, messageId: row.message_id, attempt: Number(row.attempt), ...extra }
        : text === undefined ? { runId: row.id } : { runId: row.id, text } };
    await tx.query("INSERT INTO run_control.outbox(event_id,run_id,subject,envelope) VALUES($1,$2,$3,$4)",
      [envelope.eventId, row.id, "agent.events." + row.tenant_id + "." + row.owner_uid + "." + row.session_id, JSON.stringify(envelope)]);
  }
  async workspaceCapability(workerId: string, id: string, lease: RunLease,
    sign: (reference: WorkspaceRunReference, expiresAt: number) => Promise<WorkspaceCapability>) {
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, workerId, id, lease);
      if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
      if (!row.execution_input) throw new RunError(409, "INVALID_STATE");
      const input = ExecutionInput.parse(row.execution_input);
      if (!input.definition.tools.some(tool => tool.startsWith("workspace.") || tool === "presentation.export" || tool === "presentation.create" || tool === "image.generate" || tool === "image.inspect" || tool === "ppt.workflow" || tool === "courseware.build")) throw new RunError(403, "FORBIDDEN");
      const expiresAt = Math.floor(Math.min(new Date(row.lease_expires_at as string).getTime(), new Date(row.deadline_at as string).getTime()) / 1000);
      return sign({ runId: id, workerId, ...lease }, expiresAt);
    });
  }
  async authorizeWorkspace(input: unknown): Promise<WorkspaceAuthorization> {
    const request = WorkspaceAuthorizationRequest.parse(input);
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, request.workerId, request.runId, request);
      if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
      if (!row.execution_input) throw new RunError(409, "INVALID_STATE");
      const snapshot = ExecutionInput.parse(row.execution_input);
      if (!snapshot.definition.tools.includes(request.tool)) throw new RunError(403, "FORBIDDEN");
      if (snapshot.definition.workflow) {
        const active = await activeStep(tx, row);
        const node = snapshot.definition.workflow.steps.find(s => s.id === active?.step_id);
        if (!node?.tools.includes(request.tool)) throw new RunError(403, "FORBIDDEN");
      }
      const userText=snapshot.context.messages.find(m=>m.id===snapshot.context.messageId && m.role==="user")?.content??"";
      const workflowAttachments=request.tool==="ppt.workflow"?(snapshot.context.messages.find(m=>m.id===snapshot.context.messageId)?.attachments??[]).filter(a=>!a.expiresAt||Date.parse(a.expiresAt)>Date.now()):undefined;
      const confirmedFingerprints=request.tool==="ppt.workflow"?[...userText.matchAll(/(?:^|\n)\s*确认\s+([a-f0-9]{64})\s*(?=\n|$)/g)].map(m=>m[1]!).slice(0,16):undefined;
      return { ...request,...(confirmedFingerprints?{confirmedFingerprints}:{}),...(workflowAttachments?{workflowAttachments}:{}), actor: { tenantId: String(row.tenant_id), uid: String(row.owner_uid), roles: [] },
        workspaceId: snapshot.context.binding.workspaceId, sessionId: String(row.session_id),
        leaseExpiresAt: iso(Math.min(new Date(row.lease_expires_at as string).getTime(), new Date(row.deadline_at as string).getTime())) };
    });
  }
  async knowledgeCapability(workerId: string, id: string, lease: RunLease,
    sign: (reference: WorkspaceRunReference, expiresAt: number) => Promise<WorkspaceCapability>) {
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, workerId, id, lease);
      if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
      if (!row.execution_input) throw new RunError(409, "INVALID_STATE");
      const snapshot = ExecutionInput.parse(row.execution_input);
      if (!snapshot.definition.tools.includes("knowledge.search")) throw new RunError(403, "FORBIDDEN");
      const expiresAt = Math.floor(Math.min(new Date(row.lease_expires_at as string).getTime(), new Date(row.deadline_at as string).getTime()) / 1000);
      return sign({ runId: id, workerId, ...lease }, expiresAt);
    });
  }
  async authorizeKnowledgeSources(input: unknown): Promise<KnowledgeSourceAuthorization> {
    const reference = WorkspaceRunReference.parse(input);
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, reference.workerId, reference.runId, reference);
      if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
      if (!row.execution_input) throw new RunError(409, "INVALID_STATE");
      const snapshot = ExecutionInput.parse(row.execution_input);
      if (!snapshot.definition.tools.includes("knowledge.search")) throw new RunError(403, "FORBIDDEN");
      return { ...reference, sourceIds: snapshot.definition.knowledgeSources!,
        actor: { tenantId: String(row.tenant_id), uid: String(row.owner_uid), roles: [] },
        workspaceId: snapshot.context.binding.workspaceId,
        leaseExpiresAt: iso(Math.min(new Date(row.lease_expires_at as string).getTime(), new Date(row.deadline_at as string).getTime())) };
    });
  }
  async authorizeKnowledge(input: unknown): Promise<KnowledgeAuthorization> {
    const request = KnowledgeAuthorizationRequest.parse(input);
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, request.workerId, request.runId, request);
      if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
      if (!row.execution_input) throw new RunError(409, "INVALID_STATE");
      const snapshot = ExecutionInput.parse(row.execution_input);
      if (!snapshot.definition.tools.includes(request.tool) || !snapshot.definition.knowledgeSources?.includes(request.sourceId)) throw new RunError(403, "FORBIDDEN");
      if (snapshot.definition.workflow) {
        const active = await activeStep(tx, row);
        if (!snapshot.definition.workflow.steps.find(s => s.id === active?.step_id)?.tools.includes(request.tool)) throw new RunError(403, "FORBIDDEN");
      }
      return { ...request, actor: { tenantId: String(row.tenant_id), uid: String(row.owner_uid), roles: [] },
        workspaceId: snapshot.context.binding.workspaceId,
        leaseExpiresAt: iso(Math.min(new Date(row.lease_expires_at as string).getTime(), new Date(row.deadline_at as string).getTime())) };
    });
  }
  async finish(workerId: string, id: string, input: unknown) {
    const data = FinishRun.parse(input);
    if (data.state === "succeeded" && (!data.output.isWellFormed() || data.output.includes("\0"))) throw new RunError(400, "INVALID_REQUEST");
    const resultHash = hash(data);
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, workerId, id, data);
      if (row.result_hash === resultHash) return view(row);
      if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
      if (data.state === "succeeded" && row.execution_input && ExecutionInput.parse(row.execution_input).definition.workflow) {
        const current = await progress(tx, row);
        if (!current.steps.length || current.steps.some(s => s.state !== "succeeded" && s.state !== "skipped")) throw new RunError(409, "INVALID_STATE");
        const last = (await tx.query("SELECT output FROM run_control.workflow_steps WHERE run_id=$1 AND attempt=$2 AND state='succeeded' ORDER BY position DESC LIMIT 1", [id,row.attempt])).rows[0];
        if (last?.output !== data.output) throw new RunError(409, "INVALID_STATE");
      }
      const result = await tx.query("UPDATE run_control.runs SET state=$2,output=$3,failure_code=$4,result_hash=$5,updated_at=now() " +
        "WHERE id=$1 RETURNING *", [id, data.state, data.state === "succeeded" ? data.output : null,
        data.state === "failed" ? data.failureCode : null, resultHash]);
      await releaseRunSlot(tx, id);
      if (data.state === "succeeded") {
        await tx.query("INSERT INTO run_control.result_projections(run_id) VALUES($1)", [id]);
        // JSON 转义可能把 32000 个控制字符放大到 192 KiB；超大快照通过既有授权查询获取。
        await this.event(tx, row, "run.output.snapshot.v1", undefined,
          { text: data.output.length <= 32_000 && Buffer.byteLength(JSON.stringify(data.output)) <= 100_000 ? data.output : null });
        // 当前协议回传完整结果；拆成小事件是为满足代理大小约束，不冒充模型实时流。
        const points = Array.from(data.output);
        for (let offset = 0; offset < points.length; offset += 4000) {
          await this.event(tx, row, "run.output.delta.v1", points.slice(offset, offset + 4000).join(""));
        }
      }
      await this.event(tx, row, data.state === "succeeded" ? "run.completed.v1" : "run.failed.v1");
      return view(result.rows[0]!);
    });
  }
  async cancel(actor: Principal, id: string) {
    return this.db.transaction(async tx => {
      const row = await this.own(tx, actor, id, true);
      if (row.state === "canceled") return view(row);
      if (row.state !== "queued" && row.state !== "running") throw new RunError(409, "INVALID_STATE");
      const result = await tx.query("UPDATE run_control.runs SET state='canceled',updated_at=now() WHERE id=$1 RETURNING *", [id]);
      await this.event(tx, row, "run.canceled.v1");
      // 运行中取消继续占用会话槽位，直到旧租约到期或执行端确认停止。
      return view(result.rows[0]!);
    });
  }
  async release(workerId: string, id: string, lease: RunLease) {
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, workerId, id, lease);
      if (row.state !== "canceled") throw new RunError(409, "INVALID_STATE");
      await tx.query("UPDATE run_control.runs SET lease_expires_at=clock_timestamp() WHERE id=$1", [id]);
      await releaseRunSlot(tx, id);
      return { released: true as const };
    });
  }
  async expireBatch() {
    return this.bgDb.transaction(async tx => {
      const result = await tx.query("SELECT *,deadline_at<=clock_timestamp() AS timed_out FROM run_control.runs WHERE state='running' " +
        "AND (lease_expires_at<=clock_timestamp() OR deadline_at<=clock_timestamp()) ORDER BY lease_expires_at FOR UPDATE SKIP LOCKED LIMIT 100");
      for (const row of result.rows) {
        const failureCode = row.timed_out ? "TIMEOUT" : "LEASE_EXPIRED";
        await tx.query("UPDATE run_control.runs SET state='failed',failure_code=$2,updated_at=now() WHERE id=$1",
          [row.id, failureCode]);
        await releaseRunSlot(tx, String(row.id));
        await this.event(tx, {...row,failure_code:failureCode}, "run.failed.v1");
      }
      // 不自动再次执行：租约丢失无法证明外部副作用是否发生。
      return result.rows.length;
    });
  }
  async publishBatch(publish: (subject: string, event: PublicEvent) => Promise<void>) {
    // Phase 1: short transaction claims one run's pending outbox batch and releases DB connection.
    const claimed = await this.bgDb.transaction(async tx => {
      const found = await tx.query<{ id: string }>(
        "SELECT r.id FROM run_control.runs r WHERE EXISTS " +
          "(SELECT 1 FROM run_control.outbox o WHERE o.run_id=r.id AND o.published_at IS NULL) " +
          "AND NOT EXISTS (SELECT 1 FROM run_control.result_projections p WHERE p.run_id=r.id AND p.projected_at IS NULL) " +
          "AND (r.outbox_locked_until IS NULL OR r.outbox_locked_until<=clock_timestamp()) " +
          "ORDER BY r.event_dispatch_at NULLS FIRST,r.enqueue_sequence FOR UPDATE OF r SKIP LOCKED LIMIT 1",
      );
      if (!found.rows[0]) return null;
      const runId = String(found.rows[0].id);
      await tx.query(
        "UPDATE run_control.runs SET outbox_locked_until=clock_timestamp()+($2::integer * interval '1 second') WHERE id=$1",
        [runId, DELIVERY_LEASE_SECONDS],
      );
      const events = await tx.query(
        "SELECT event_id,subject,envelope FROM run_control.outbox WHERE run_id=$1 AND published_at IS NULL ORDER BY sequence LIMIT 50",
        [runId],
      );
      return { runId, events: events.rows };
    });
    if (!claimed || !claimed.events.length) return 0;

    // Phase 2: perform outbound NATS publish outside any database transaction.
    const publishedIds: string[] = [];
    let failedError: unknown;
    for (const row of claimed.events) {
      try {
        await publish(String(row.subject), row.envelope as PublicEvent);
        publishedIds.push(String(row.event_id));
      } catch (error) {
        failedError = error;
        break;
      }
    }

    // Phase 3: short transaction records published events and releases the delivery lease.
    await this.bgDb.transaction(async tx => {
      if (publishedIds.length) {
        await tx.query("UPDATE run_control.outbox SET published_at=now() WHERE event_id=ANY($1::uuid[])", [publishedIds]);
      }
      await tx.query(
        "UPDATE run_control.runs SET outbox_locked_until=NULL,event_dispatch_at=clock_timestamp() WHERE id=$1",
        [claimed.runId],
      );
    });
    if (failedError !== undefined) throw failedError;
    return publishedIds.length;
  }
  async projectBatch(deliver: (actor: Principal, sessionId: string, result: AssistantResult) => Promise<void>) {
    // Phase 1: claim one due projection ticket with a short lease and release DB connection.
    const row = await this.bgDb.transaction(async tx => {
      const found = await tx.query(
        "SELECT p.run_id,p.attempts,r.tenant_id,r.owner_uid,r.session_id,r.message_id,r.output " +
          "FROM run_control.result_projections p JOIN run_control.runs r ON r.id=p.run_id " +
          "WHERE p.projected_at IS NULL AND p.next_attempt_at<=clock_timestamp() " +
          "AND (p.locked_until IS NULL OR p.locked_until<=clock_timestamp()) " +
          "ORDER BY p.next_attempt_at,r.enqueue_sequence FOR UPDATE OF p SKIP LOCKED LIMIT 1",
      );
      const picked = found.rows[0];
      if (!picked) return null;
      await tx.query(
        "UPDATE run_control.result_projections SET locked_until=clock_timestamp()+($2::integer * interval '1 second') WHERE run_id=$1",
        [picked.run_id, DELIVERY_LEASE_SECONDS],
      );
      return picked;
    });
    if (!row) return "idle" as const;

    // Phase 2: deliver assistant reply to Chat service outside the DB transaction.
    let ok = false;
    try {
      await deliver(
        { tenantId: String(row.tenant_id), uid: String(row.owner_uid), roles: [] },
        String(row.session_id),
        { runId: String(row.run_id), messageId: String(row.message_id), output: String(row.output) },
      );
      ok = true;
    } catch {
      ok = false;
    }

    // Phase 3: short transaction records completion or schedules exponential backoff retry.
    if (!ok) {
      const delay = Math.min(60, 2 ** Math.min(Number(row.attempts), 6));
      await this.bgDb.transaction(tx =>
        tx.query(
          "UPDATE run_control.result_projections SET attempts=attempts+1,next_attempt_at=clock_timestamp()+($2::integer * interval '1 second'),locked_until=NULL WHERE run_id=$1",
          [row.run_id, delay],
        ),
      );
      return "retry" as const;
    }
    try {
      await this.bgDb.transaction(tx =>
        tx.query(
          "UPDATE run_control.result_projections SET attempts=attempts+1,projected_at=clock_timestamp(),locked_until=NULL WHERE run_id=$1",
          [row.run_id],
        ),
      );
    } catch (error) {
      // Best-effort lease release on local commit failure so retry does not wait for the 30s lease.
      await this.bgDb.query("UPDATE run_control.result_projections SET locked_until=NULL WHERE run_id=$1", [row.run_id]).catch(() => undefined);
      throw error;
    }
    return "projected" as const;
  }
  private async audit(tx: Sql, row: Record<string, unknown>, action: AuditRecord["action"]) {
    const record = AuditRecord.parse({ eventId: uuid(), occurredAt: new Date().toISOString(), producer: "dsh-agent-run-control",
      tenantId: row.tenant_id, ownerUid: row.owner_uid, runId: row.id, sessionId: row.session_id, action });
    await tx.query("INSERT INTO run_control.support_outbox(id,kind,payload) VALUES($1,'audit',$2)", [record.eventId, JSON.stringify(record)]);
  }
  async reportUsage(workerId: string, id: string, lease: RunLease, value: unknown) {
    const report = ModelCallReport.parse(value);
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, workerId, id, lease);
      if (!row.execution_input) throw new RunError(409, "INVALID_STATE");
      const input = ExecutionInput.parse(row.execution_input);
      if (report.call > input.definition.execution.maxTurns) throw new RunError(409, "INVALID_STATE");
      let previous = (await tx.query("SELECT * FROM run_control.model_calls WHERE run_id=$1 AND attempt=$2 AND call=$3", [id, lease.attempt, report.call])).rows[0];
      if (report.phase === "started") {
        // 重复开始也要检查当前租约，确认丢失不能成为取消后调用模型的许可。
        if (row.state !== "running" || row.lease_valid !== true) throw new RunError(409, "LEASE_LOST");
        let stepId: string | null = null;
        if (input.definition.workflow) {
          const active = await activeStep(tx, row), node = input.definition.workflow.steps.find(s => s.id === active?.step_id);
          if (!node) throw new RunError(409, "INVALID_STATE");
          stepId = node.id;
          if (previous && previous.step_id !== stepId) throw new RunError(409, "INVALID_STATE");
          const used = (await tx.query("SELECT count(*) AS count FROM run_control.model_calls WHERE run_id=$1 AND attempt=$2 AND step_id=$3", [id,lease.attempt,stepId])).rows[0]!;
          if (!previous && Number(used.count) >= node.maxTurns) throw new RunError(409, "INVALID_STATE");
        }
        if (previous) {
          if (previous.final_report) throw new RunError(409, "INVALID_STATE");
          return { recorded: true as const };
        }
        if (report.call > 1) {
          const prior = (await tx.query("SELECT final_report FROM run_control.model_calls WHERE run_id=$1 AND attempt=$2 AND call=$3", [id, lease.attempt, report.call - 1])).rows[0];
          if (!prior?.final_report) throw new RunError(409, "INVALID_STATE");
        }
        previous = (await tx.query("INSERT INTO run_control.model_calls(run_id,attempt,call,step_id) VALUES($1,$2,$3,$4) RETURNING *", [id, lease.attempt, report.call, stepId])).rows[0]!;
        await this.event(tx, row, "run.status.v1", undefined, { phase: "waiting_model", call: report.call, ...(stepId ? { stepId } : {}) });
      } else {
        // 只补记已开始调用的计量，可在取消/超时后完成；绝不恢复租约或执行权限。
        if (!previous) throw new RunError(409, "INVALID_STATE");
        if (previous.final_report) {
          const same = (await tx.query("SELECT final_report=$4::jsonb AS same FROM run_control.model_calls WHERE run_id=$1 AND attempt=$2 AND call=$3", [id, lease.attempt, report.call, JSON.stringify(report)])).rows[0]!.same;
          if (!same) throw new RunError(409, "IDEMPOTENCY_CONFLICT");
          return { recorded: true as const };
        }
        await tx.query("UPDATE run_control.model_calls SET final_report=$4 WHERE run_id=$1 AND attempt=$2 AND call=$3", [id, lease.attempt, report.call, JSON.stringify(report)]);
      }
      const event = ModelUsageEvent.parse({ eventId: uuid(), runId: id, attempt: lease.attempt,
        actor: { tenantId: row.tenant_id, uid: row.owner_uid, roles: [] }, provider: input.definition.model.provider,
        model: input.definition.model.name, startedAt: iso(previous.started_at), report });
      await tx.query("INSERT INTO run_control.support_outbox(id,kind,payload) VALUES($1,'model-usage',$2)", [event.eventId, JSON.stringify(event)]);
      return { recorded: true as const };
    });
  }
  async supportBatch(deliver: (kind: "audit" | "quota-close" | "model-usage", payload: unknown) => Promise<void>) {
    // Phase 1: claim one due support ticket with a short lease and release DB connection.
    const row = await this.bgDb.transaction(async tx => {
      const found = await tx.query(
        "SELECT id,kind,payload,attempts FROM run_control.support_outbox " +
          "WHERE delivered_at IS NULL AND next_attempt_at<=clock_timestamp() " +
          "AND (locked_until IS NULL OR locked_until<=clock_timestamp()) " +
          "ORDER BY next_attempt_at,id FOR UPDATE SKIP LOCKED LIMIT 1",
      );
      const picked = found.rows[0];
      if (!picked) return null;
      await tx.query(
        "UPDATE run_control.support_outbox SET locked_until=clock_timestamp()+($2::integer * interval '1 second') WHERE id=$1",
        [picked.id, DELIVERY_LEASE_SECONDS],
      );
      return picked;
    });
    if (!row) return "idle" as const;

    // Phase 2: deliver to Quota / Audit outside any database transaction.
    let ok = false;
    try {
      await deliver(row.kind as "audit" | "quota-close" | "model-usage", row.payload);
      ok = true;
    } catch {
      ok = false;
    }

    // Phase 3: short transaction records completion or schedules exponential backoff retry.
    if (!ok) {
      await this.bgDb.transaction(tx =>
        tx.query(
          "UPDATE run_control.support_outbox SET attempts=attempts+1,next_attempt_at=clock_timestamp()+($2::integer*interval '1 second'),locked_until=NULL WHERE id=$1",
          [row.id, Math.min(60, 2 ** Math.min(Number(row.attempts), 6))],
        ),
      );
      return "retry" as const;
    }
    try {
      await this.bgDb.transaction(tx =>
        tx.query(
          "UPDATE run_control.support_outbox SET delivered_at=clock_timestamp(),attempts=attempts+1,locked_until=NULL WHERE id=$1",
          [row.id],
        ),
      );
    } catch (error) {
      await this.bgDb.query("UPDATE run_control.support_outbox SET locked_until=NULL WHERE id=$1", [row.id]).catch(() => undefined);
      throw error;
    }
    return "delivered" as const;
  }
  async queueDepth(tenantId?: string): Promise<{ queuedTotal: number; queuedTenant: number; activeTotal: number; maxActive: number }> {
    const row = (await this.db.query(
      "SELECT " +
        "count(*) FILTER (WHERE state='queued')::integer AS queued_total, " +
        "count(*) FILTER (WHERE state='queued' AND ($1::text IS NOT NULL AND tenant_id=$1))::integer AS queued_tenant, " +
        "count(*) FILTER (WHERE state='running' OR (state='canceled' AND lease_expires_at>clock_timestamp()))::integer AS active_total " +
      "FROM run_control.runs WHERE state IN ('queued','running','canceled')",
      [tenantId ?? null],
    )).rows[0]!;
    return {
      queuedTotal: Number(row.queued_total),
      queuedTenant: Number(row.queued_tenant),
      activeTotal: Number(row.active_total),
      maxActive: this.config.maxActive,
    };
  }
  async metrics(): Promise<Record<string, number>> {
    const row = (await this.db.query("SELECT " +
      "(SELECT count(*) FROM run_control.runs WHERE state='queued') AS runs_queued," +
      "(SELECT count(*) FROM run_control.runs WHERE state='running') AS runs_running," +
      "(SELECT count(*) FROM run_control.runs WHERE state='running' AND (lease_expires_at<=clock_timestamp() OR deadline_at<=clock_timestamp())) AS runs_overdue," +
      "(SELECT count(*) FROM run_control.support_outbox WHERE delivered_at IS NULL AND next_attempt_at<=clock_timestamp()) AS support_due," +
      "(SELECT count(*) FROM run_control.support_outbox WHERE delivered_at IS NULL) AS support_pending," +
      "(SELECT COALESCE(GREATEST(EXTRACT(EPOCH FROM clock_timestamp()-min(created_at)),0),0) FROM run_control.support_outbox WHERE delivered_at IS NULL) AS support_oldest_age_seconds," +
      "(SELECT COALESCE(max(attempts),0) FROM run_control.support_outbox WHERE delivered_at IS NULL) AS support_max_attempts," +
      "(SELECT COALESCE(GREATEST(EXTRACT(EPOCH FROM clock_timestamp()-min(created_at)),0),0) FROM run_control.support_outbox WHERE delivered_at IS NULL AND attempts>0) AS support_retry_oldest_age_seconds," +
      "(SELECT count(*) FROM run_control.result_projections WHERE projected_at IS NULL) AS projections_pending," +
      "(SELECT COALESCE(max(attempts),0) FROM run_control.result_projections WHERE projected_at IS NULL) AS projections_max_attempts")).rows[0]!;
    return Object.fromEntries(Object.entries(row).map(([key,value]) => [key, Number(value)]));
  }
}
