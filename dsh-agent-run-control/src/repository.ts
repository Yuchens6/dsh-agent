import { NO_MATCHING_CONTINUATION } from "@dsh-agent/contracts";
import {ObjectStore} from "./objects/store.js";
import type {ObjectCommand,ObjectBinding,ObjectOperation} from "@dsh-agent/contracts";
import { Blocked,TeachingStore } from "@dsh-agent/qinghe-design";
import type { ShelfQuery, ApplicationBinding, TeachingCommand,TeachingOperation } from "@dsh-agent/contracts";
import { MemoryStore } from "@dsh-agent/memory/store";
import type { MemoryManage, MemoryOperation, MemoryResult } from "@dsh-agent/contracts";
import { publishRunBatch } from "./outbox.js";
import type { ExecutionPool } from "@dsh-agent/contracts";
import { createHash } from "node:crypto";
import { traceparent } from "@dsh-agent/observability";
import { v7 as uuid } from "uuid";
import { canSearchTeaching, RunRequest, FinishRun, ExecutionInput, WorkspaceAuthorizationRequest, type WorkspaceAuthorization, type WorkspaceCapability, type AssistantResult, type Run, type Principal, type RunLease, type ClaimedRun, type ErrorCode, type PublicEvent } from "@dsh-agent/contracts";
import type { Database, Sql } from "./database.js";
import { RunAuditRecord as AuditRecord, QuotaClose, ModelCallReport, ModelUsageEvent } from "@dsh-agent/contracts";
import { activeStep, progress } from "./workflow.js";
import { KnowledgeAuthorizationRequest, WorkspaceRunReference, type KnowledgeAuthorization, type KnowledgeSourceAuthorization } from "@dsh-agent/contracts";
import { WorkerProgress } from "@dsh-agent/contracts";
import { recordProgress } from "./reliable-progress.js";
import { skillPage } from "./skill-calls.js";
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
    private config: import("./scheduler.js").SchedulerConfig = { leaseSeconds: 30, timeoutSeconds: 120, maxActive: 64 },
    private dispatch = { userActive: 2, tenantActive: 32, agingSeconds: 60 },
    private affinitySeconds = 0,
    backgroundDb?: Database,
    private heavyDefinitions: ReadonlySet<string> = new Set(),
    private onReady?: (pool: string, owner?: string) => void,
  ) {
    const reserve = config.standardReserve ?? 0;
    if (!Number.isInteger(reserve) || reserve < 0 || reserve >= config.maxActive) throw new Error("Invalid standard reserve");
    this.bgDb = backgroundDb ?? db;
    if(!Number.isInteger(affinitySeconds) || affinitySeconds<0 || affinitySeconds>600 || affinitySeconds>0 && affinitySeconds<10)throw new Error("Invalid affinity lease");
    if (![config.leaseSeconds, config.timeoutSeconds, config.maxActive].every(v => Number.isSafeInteger(v) && v > 0) ||
      config.leaseSeconds > config.timeoutSeconds || config.timeoutSeconds > 3600 || config.maxActive > 100000) throw new Error("Invalid scheduler configuration");
    if (!Object.values(dispatch).every(v=>Number.isSafeInteger(v)&&v>0&&v<=3600)) throw new Error("Invalid dispatch limits");
  }
  async accept(input: unknown) {
    const request = RunRequest.parse(input);
    const parent=traceparent() ?? request.traceparent;
    if (request.subjectId !== request.payload.messageId) throw new RunError(400, "INVALID_REQUEST");
    const pool = this.heavyDefinitions.has(request.payload.definitionId ?? "") ? "heavy" : "standard";
    const admitted = await this.db.transaction(async tx => {
      const inserted = await tx.query("INSERT INTO run_control.runs(id,tenant_id,owner_uid,session_id,message_id,state,trace_id,trace_parent,execution_pool) " +
        "VALUES($1,$2,$3,$4,$5,'queued',$6,$7,$8) ON CONFLICT(session_id,message_id) DO NOTHING RETURNING id",
        [uuid(), request.tenantId, request.ownerUid, request.sessionId, request.payload.messageId, request.traceId, parent ?? null, pool]);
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
      const owner = inserted.rows.length && this.onReady && this.affinitySeconds
        ? (await tx.query("SELECT worker_id FROM run_control.session_owners WHERE session_id=$1 AND expires_at>clock_timestamp()", [request.sessionId])).rows[0]
        : undefined;
      return { run: view(row), created: !!inserted.rows.length, owner: owner ? String(owner.worker_id) : undefined };
    });
    if (admitted.created) {
      try { this.onReady?.(pool, admitted.owner); } catch { /* Idle polling recovers missed notifications. */ }
    }
    return admitted.run;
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
  async settledMessages(actor: Principal, sessionId: string) {
    // Same ordered UUID set as Chat, including failed turns and fully stopped cancellations.
    // Until a successful result reaches Chat, its history cannot seed a new native session.
    const { rows } = await this.db.query(
      "SELECT encode(sha256(convert_to(string_agg(r.message_id::text,'' ORDER BY r.message_id),'UTF8')),'hex') AS digest " +
      "FROM run_control.runs r LEFT JOIN run_control.result_projections p ON p.run_id=r.id " +
      "WHERE r.session_id=$1 AND r.tenant_id=$2 AND r.owner_uid=$3 AND (" +
      "(r.state='succeeded' AND p.projected_at IS NOT NULL) OR r.state='failed' OR " +
      "(r.state='canceled' AND (r.lease_expires_at IS NULL OR r.lease_expires_at<=clock_timestamp())))",
      [sessionId, actor.tenantId, actor.uid]);
    return { digest: rows[0]!.digest };
  }
  async claim(workerId: string, pool: ExecutionPool = "mixed"): Promise<ClaimedRun | null> {
    return this.db.transaction(async tx => {
      const row = await claimNextRun(tx, workerId, this.config, this.dispatch, this.affinitySeconds, pool);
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
  async objects(actor:Principal,workspace:string,command?:ObjectCommand,binding?:ObjectBinding) {
    return this.db.transaction(async tx=>{
      const store=await ObjectStore.open(tx,actor,workspace,!!command);
      return command?store.manage(command,binding):store.view();
    });
  }
  async objectVersion(actor:Principal,workspace:string,revision:number) {
    return this.db.transaction(async tx=>{
      const version=await (await ObjectStore.open(tx,actor,workspace,false)).version(revision);
      if(!version)throw new RunError(404,"NOT_FOUND");
      return version;
    });
  }
  async objectTool(workerId:string,id:string,lease:RunLease,op:ObjectOperation) {
    return this.db.transaction(async tx=>{
      const row=await this.leased(tx,workerId,id,lease);
      if(row.state!=="running"|| !row.lease_valid)throw new RunError(409,"LEASE_LOST");
      const {definition,context}=ExecutionInput.parse(row.execution_input);
      const active=await activeStep(tx,row);
      const step=definition.workflow?.steps.find(s=>s.id===active?.step_id);
      if(!definition.objectPolicy || !step?.access || !step.tools.includes("project.objects"))throw new RunError(403,"FORBIDDEN");
      const actor={tenantId:String(row.tenant_id),uid:String(row.owner_uid)};
      const store=await ObjectStore.open(tx,actor,context.binding.workspaceId,op.action==="draft");
      const result=await store.invoke(definition,step.access,context.taskId,id,context.messageId,op);
      if(!(await this.leased(tx,workerId,id,lease)).lease_valid)throw new RunError(409,"LEASE_LOST");
      return result;
    });
  }
  async teaching(actor:Principal,workspaceId:string,command?:TeachingCommand,binding?:ApplicationBinding) {
    if(!command)return TeachingStore.read(this.db,actor,workspaceId);
    return this.db.transaction(async tx=>{
      const design=await TeachingStore.bind(tx,actor,workspaceId,true);
      return design.manage(command,binding);
    });
  }
  async teachingStorage(actor:Principal,workspaceId:string){
    return this.db.transaction(async tx=>(await TeachingStore.bind(tx,actor,workspaceId,false)).storage());
  }
  async teachingShelf(actor:Principal,workspaceId:string,query:ShelfQuery){
    return this.db.transaction(async tx=>TeachingStore.listMaterials(tx,actor,workspaceId,query));
  }
  async teachingAsset(actor:Principal,workspaceId:string,id:string,version:number){
    return this.db.transaction(async tx=>{
      const asset=await (await TeachingStore.bind(tx,actor,workspaceId,false)).asset(id,version);
      if(!asset)throw new RunError(404,"NOT_FOUND");
      return asset;
    });
  }
  async teachingVersion(actor:Principal,workspaceId:string,revision:number) {
    return this.db.transaction(async tx=>{
      const result=await (await TeachingStore.bind(tx,actor,workspaceId,false)).version(revision);
      if(!result) throw new RunError(404,"NOT_FOUND");
      return result;
    });
  }
  async teachingTool(workerId:string,id:string,lease:RunLease,op:TeachingOperation) {
    return this.db.transaction(async tx=>{
      const row=await this.leased(tx,workerId,id,lease);
      if(row.state!=="running" || !row.lease_valid) throw new RunError(409,"LEASE_LOST");
      if(!row.execution_input) throw new RunError(409,"INVALID_STATE");
      const {definition,context,skillLibrary}=ExecutionInput.parse(row.execution_input);
      const active=await activeStep(tx,row);
      const step=definition.workflow?.steps.find(s=>s.id===active?.step_id);
      if(!definition.tools.includes("teaching.design") || (definition.workflow && !step?.tools.includes("teaching.design")))
        throw new RunError(403,"FORBIDDEN");
      const actor={tenantId:String(row.tenant_id),uid:String(row.owner_uid)};
      const store=await TeachingStore.bind(tx,actor,context.binding.workspaceId,op.action==="draft"||op.action==="sync"||op.action==="suggestPoints");
      const result=await store.invoke(context.taskId,step?.id ?? "router",{sourceTurnId:context.messageId,runId:id},op,async refs=>{
        if(!definition.memory?.enabled || step?.access?.memory===false) return false;
        return (await MemoryStore.bind(tx,actor)).permitsReferences(definition.memory,refs);
      },definition,skillLibrary);
      if(!(await this.leased(tx,workerId,id,lease)).lease_valid) throw new RunError(409,"LEASE_LOST");
      return result;
    });
  }
  async memories(actor: Principal, change?: MemoryManage, after?: string) {
    return this.db.transaction(async tx => {
      const store = await MemoryStore.bind(tx,actor);
      return change ? store.manage(change) : store.page(after);
    });
  }
  async memory(workerId: string, id: string, lease: RunLease, operation: MemoryOperation): Promise<MemoryResult> {
    return this.db.transaction(async tx => {
      const row = await this.leased(tx,workerId,id,lease);
      if (row.state !== "running" || !row.lease_valid) throw new RunError(409,"LEASE_LOST");
      if (!row.execution_input) throw new RunError(409,"INVALID_STATE");
      const input = ExecutionInput.parse(row.execution_input);
      const policy = input.definition.memory;
      if (!policy?.enabled) return {status:"disabled",items:[]};
      if(input.definition.application || input.definition.objectPolicy) {
        const active=await activeStep(tx,row);
        const steps=input.definition.workflow!.steps;
        // The worker recalls once before the first native step. Only permitted steps receive that result.
        const allowed=active ? steps.some(s=>s.id===active.step_id && s.access && s.access.memory!==false)
          : operation.action==="recall" && steps.some(s=>s.access?.memory!==false);
        if(!allowed) return {status:"denied",items:[]};
      }
      const store = await MemoryStore.bind(tx,{tenantId:String(row.tenant_id),uid:String(row.owner_uid)});
      const result = await store.execute(policy,String(row.session_id),input.context.messages.at(-1)!.content,operation);
      const valid = await tx.query("SELECT 1 FROM run_control.runs WHERE id=$1 AND lease_expires_at>clock_timestamp() AND deadline_at>clock_timestamp()", [id]);
      if (!valid.rows.length) throw new RunError(409,"LEASE_LOST");
      return result;
    });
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
    // The resolver and the browser cannot supply a continuation. Claim it under the run and project locks.
    delete input.continuation;
    if (input.runId !== id || input.context.sessionId !== initial.session_id || input.context.messageId !== initial.message_id ||
      input.definition.id !== input.context.binding.agentDefinitionId || input.definition.version !== input.context.binding.agentDefinitionVersion ||
      input.context.messages.some(m => m.sessionId !== initial.session_id) ||
      input.context.messages.at(-1)!.id !== initial.message_id || input.context.messages.at(-1)!.role !== "user" ||
      input.context.truncated) throw new RunError(503, "DEPENDENCY_UNAVAILABLE");
    if(saved){
      if(input.context.historyMode==="native" || input.context.taskId!==saved.context.taskId || hash(input.context.binding)!==hash(saved.context.binding) ||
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
      if(input.context.taskId && input.definition.tools.includes("teaching.design")){
        const store=await TeachingStore.bind(tx,actor,input.context.binding.workspaceId,true);
        try{
          const next=await store.begin(input.context.taskId,input.definition,id);
          if(next)input.continuation=next;
        }catch(error){
          if(error instanceof Blocked)throw new RunError(409,"INVALID_STATE");
          throw error;
        }
      }
      await tx.query("UPDATE run_control.runs SET execution_input=$2 WHERE id=$1", [id, JSON.stringify(input)]);
      return input;
    });
  }
  async reportProgress(workerId: string, id: string, value: unknown) {
    const data = WorkerProgress.parse(value), digest = hash(data);
    return this.db.transaction(async tx => {
      const row = await this.leased(tx, workerId, id, data.lease);
      return recordProgress(tx, row, data, digest, (type, fields) => this.event(tx, row, type, undefined, fields));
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
      const teaching=snapshot.definition.tools.includes("teaching.design");
      const actor={tenantId:String(row.tenant_id),uid:String(row.owner_uid),roles:[]};
      if (snapshot.definition.workflow) {
        const active = await activeStep(tx, row);
        const step=snapshot.definition.workflow.steps.find(s=>s.id===active?.step_id);
        if (!step?.tools.includes(request.tool) || teaching && !canSearchTeaching(step)) throw new RunError(403,"FORBIDDEN");
      }
      const requiredFilters=teaching ? (await TeachingStore.bind(tx,actor,snapshot.context.binding.workspaceId,false))
        .searchScope(snapshot.context.taskId,snapshot.definition) : undefined;
      if(teaching && (!snapshot.definition.workflow || !requiredFilters)) throw new RunError(403,"FORBIDDEN");
      return { ...request, actor, ...(requiredFilters?{requiredFilters}:{}),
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
        const expected=last?.output??(ExecutionInput.parse(row.execution_input).continuation?NO_MATCHING_CONTINUATION:undefined);
        if (expected !== data.output) throw new RunError(409, "INVALID_STATE");
      }
      if(row.execution_input){
        const snapshot=ExecutionInput.parse(row.execution_input);
        if(snapshot.continuation){
          const store=await TeachingStore.bind(tx,{tenantId:String(row.tenant_id),uid:String(row.owner_uid)},snapshot.context.binding.workspaceId,true);
          await store.end(id,data.state==="succeeded");
        }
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
    return publishRunBatch(this.bgDb, publish);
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
