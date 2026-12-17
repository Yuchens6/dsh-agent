import { isDeepStrictEqual } from "node:util";
import type { SessionUpgrade, UpgradeCandidate, VersionChoice } from "@dsh-agent/contracts";
import { traceparent } from "@dsh-agent/observability";
import { createHash } from "node:crypto";
import { v7 as uuid } from "uuid";
import { SessionBinding, AssistantResult, ExecutionContext, EXECUTION_HISTORY_MAX_BYTES, runRequestSubject, type Principal, type Session, type Message, type PublicEvent } from "@dsh-agent/contracts";
import type { Database, Sql } from "./database.js";
import { UpdateSession, DefinitionReference, StartConversation } from "@dsh-agent/contracts";
import { enqueueAudit, publishAuditBatch } from "./audit.js";
import type { ChatAuditRecord } from "@dsh-agent/contracts";
import { admitMessage, defaultAdmission, validateAdmission, type AdmissionPolicy } from "./admission.js";
import { ProjectRepository } from "./projects.js";
import type { Workspace } from "@dsh-agent/contracts";

import { ChatError } from "./errors.js";
import { attachmentScope,resolveAttachments,attachmentRecord } from "./attachments.js";
export { ChatError } from "./errors.js";
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const timestamp = (v: unknown) => new Date(v as string).toISOString();
const session = (r: Record<string, unknown>): Session => ({
  id: String(r.id), title: String(r.title),
  agentDefinitionId: String(r.agent_definition_id), agentDefinitionVersion: Number(r.agent_definition_version),
  workspaceId: r.workspace_id === null ? null : String(r.workspace_id), createdAt: timestamp(r.created_at),
  archived: Boolean(r.archived), revision: Number(r.revision),
  ...(r.project_id ? { projectId: String(r.project_id) } : {}),
});
const message = (r: Record<string, unknown>): Message => ({
  ...(Array.isArray(r.attachments)&&r.attachments.length?{attachments:r.attachments}:{}),
  id: String(r.id), sessionId: String(r.session_id), role: r.role as Message["role"],
  ...(r.role === "assistant" ? { runId: String(r.run_id), replyToMessageId: String(r.reply_to_message_id) } : {}),
  content: String(r.content), createdAt: timestamp(r.created_at),
});
export interface ChatRepositoryOptions {
  upgrades?: {
    candidate(actor: Principal, ref: DefinitionReference): Promise<UpgradeCandidate>;
    settled(actor: Principal, sessionId: string): Promise<{ digest: string | null }>;
  };
  /** Number of NATS run request shards (1 preserves legacy single subject). */
  runRequestShards?: number;
  /** Dedicated background database pool for outbox/audit delivery loops. */
  backgroundDb?: Database;
  checkBroker?: () => void;
  /** Optional end-to-end queue backpressure guard checked before accepting new messages. */
  checkQueueBackpressure?: (actor: Principal) => Promise<void>;
}

export class ChatRepository {
  readonly projects: ProjectRepository;
  private readonly upgrades: ChatRepositoryOptions["upgrades"];
  private readonly bgDb: Database;
  private readonly runRequestShards: number;
  private readonly checkBroker?: () => void;
  private readonly checkQueueBackpressure?: (actor: Principal) => Promise<void>;
  constructor(
    private db: Database,
    private provision: (actor: Principal, definition?: DefinitionReference, workspaceId?: string) => Promise<SessionBinding>,
    private admission: AdmissionPolicy = defaultAdmission,
    ensureProjectWorkspace?: (actor: Principal, projectId: string) => Promise<Workspace>,
    options: ChatRepositoryOptions = {},
  ) {
    validateAdmission(admission);
    this.upgrades = options.upgrades;
    this.projects = new ProjectRepository(db, ensureProjectWorkspace);
    this.bgDb = options.backgroundDb ?? db;
    this.runRequestShards = options.runRequestShards ?? 1;
    if (!Number.isInteger(this.runRequestShards) || this.runRequestShards < 1 || this.runRequestShards > 256) {
      throw new Error("Invalid runRequestShards configuration");
    }
    this.checkBroker = options.checkBroker;
    this.checkQueueBackpressure = options.checkQueueBackpressure;
  }
  private async binding(actor: Principal, definition?: DefinitionReference, projectId?: string) {
    const project = projectId ? await this.projects.get(actor, projectId) : undefined;
    const binding = SessionBinding.parse(await this.provision(actor, definition, project?.workspaceId));
    if (project && binding.workspaceId !== project.workspaceId) throw new ChatError(503, "DEPENDENCY_UNAVAILABLE");
    return binding;
  }

  private async own(tx: Sql, actor: Principal, id: string, lock = false) {
    const { rows } = await tx.query(
      "SELECT * FROM chat.conversations WHERE id=$1 AND tenant_id=$2 AND owner_uid=$3" +
      (lock ? " FOR UPDATE" : ""), [id, actor.tenantId, actor.uid]);
    if (!rows[0]) throw new ChatError(404, "NOT_FOUND");
    return rows[0];
  }
  async get(actor: Principal, id: string) { return session(await this.own(this.db, actor, id)); }
  async attachments(actor:Principal,id:string,limit:number,after?:string){
    await this.own(this.db,actor,id);
    const rows=(await this.db.query("SELECT a.id,a.image,a.file,a.media_type,a.expires_at FROM chat.attachments a WHERE tenant_id=$1 AND owner_uid=$2 AND ($4::uuid IS NULL OR a.id>$4) AND EXISTS(SELECT 1 FROM chat.message_attachments m WHERE m.attachment_id=a.id AND m.session_id=$3) ORDER BY a.id LIMIT $5",[actor.tenantId,actor.uid,id,after??null,limit+1])).rows;
    return {items:rows.slice(0,limit).map(attachmentRecord),nextCursor:rows.length>limit?String(rows[limit-1]!.id):null};
  }
  async update(actor: Principal, id: string, input: unknown) {
    const data = UpdateSession.parse(input);
    return this.db.transaction(async tx => {
      const prior = await this.own(tx, actor, id, true);
      if (Number(prior.revision) !== data.expectedRevision) throw new ChatError(409, "VERSION_CONFLICT");
      const updated = session((await tx.query("UPDATE chat.conversations SET title=COALESCE($2,title),archived=COALESCE($3,archived),revision=revision+1 WHERE id=$1 RETURNING *",
        [id, data.title ?? null, data.archived ?? null])).rows[0]!);
      await this.audit(tx, actor, id, id, "session.updated", { revision: updated.revision, archived: updated.archived });
      return updated;
    });
  }
  async list(actor: Principal, limit: number, after?: string, projectId?: string) {
    if (projectId) await this.projects.get(actor, projectId);
    const { rows } = await this.db.query(
      "SELECT * FROM chat.conversations WHERE tenant_id=$1 AND owner_uid=$2 " +
      "AND ($3::uuid IS NULL OR id < $3) AND ($5::uuid IS NULL OR project_id=$5) ORDER BY id DESC LIMIT $4",
      [actor.tenantId, actor.uid, after ?? null, limit + 1, projectId ?? null]);
    return { items: rows.slice(0, limit).map(session),
      nextCursor: rows.length > limit ? String(rows[limit - 1]!.id) : null };
  }
  async history(actor: Principal, id: string, limit: number, after?: string) {
    await this.own(this.db, actor, id);
    let position: unknown = null;
    if (after) {
      const cursor = await this.db.query("SELECT position FROM chat.conversation_messages WHERE id=$1 AND session_id=$2 AND tenant_id=$3 AND owner_uid=$4",
        [after, id, actor.tenantId, actor.uid]);
      if (!cursor.rows[0]) throw new ChatError(404, "NOT_FOUND");
      position = cursor.rows[0].position;
    }
    const { rows } = await this.db.query(
      "SELECT * FROM chat.conversation_messages WHERE session_id=$1 AND tenant_id=$2 AND owner_uid=$3 " +
      "AND ($4::bigint IS NULL OR position > $4) ORDER BY position LIMIT $5",
      [id, actor.tenantId, actor.uid, position, limit + 1]);
    return { items: rows.slice(0, limit).map(message),
      nextCursor: rows.length > limit ? String(rows[limit - 1]!.id) : null };
  }
  async executionContext(actor: Principal, id: string, messageId: string,mode:"full"|"native"="full"): Promise<ExecutionContext> {
    return this.db.transaction(async tx => {
      const conversation = await this.own(tx, actor, id, true);
      if (!conversation.workspace_id) throw new ChatError(409, "INVALID_STATE");
      const target = await tx.query("SELECT * FROM chat.conversation_messages WHERE id=$1 AND session_id=$2 AND role='user'",
        [messageId, id]);
      if (!target.rows[0]) throw new ChatError(404, "NOT_FOUND");
      const binding = { workspaceId: conversation.workspace_id, agentDefinitionId: conversation.agent_definition_id,
        agentDefinitionVersion: Number(target.rows[0].agent_definition_version ?? conversation.agent_definition_version) };
      if(mode==="native"){
        const attachmentMessages:NonNullable<ExecutionContext["attachmentMessages"]>=[];
        let after:unknown=null,size=0;
        do {
          const page=await tx.query("SELECT id,position,attachments FROM chat.conversation_messages WHERE session_id=$1 AND role='user' AND position<=$2 AND jsonb_array_length(attachments)>0 AND ($3::bigint IS NULL OR position>$3) ORDER BY position LIMIT 100",[id,target.rows[0].position,after]);
          if(!page.rows.length)break;
          for(const row of page.rows){const item={id:String(row.id),attachments:row.attachments as NonNullable<Message["attachments"]>};size+=Buffer.byteLength(JSON.stringify(item));if(size>EXECUTION_HISTORY_MAX_BYTES)throw new ChatError(413,"INVALID_REQUEST");attachmentMessages.push(item);}
          after=page.rows.at(-1)!.position;
        }while(true);
        return ExecutionContext.parse({sessionId:id,messageId,historyMode:"native",messages:[message(target.rows[0])],attachmentMessages,truncated:false,
          ...(attachmentMessages.length?{attachmentScope:attachmentScope(actor)}:{}),
          binding });
      }
      const messages: Message[] = [];
      let cursor: unknown = null, bytes = 2;
      // 数据库分页不是上下文保留策略；导出截至当前提问的全部记录。
      while (true) {
        const users = await tx.query("SELECT * FROM chat.conversation_messages WHERE session_id=$1 AND role='user' AND position<=$2 " +
          "AND ($3::bigint IS NULL OR position>$3) ORDER BY position LIMIT 100", [id, target.rows[0].position, cursor]);
        if (!users.rows.length) break;
        const answers = await tx.query("SELECT * FROM chat.conversation_messages WHERE session_id=$1 AND role='assistant' AND reply_to_message_id=ANY($2::uuid[])",
          [id, users.rows.map(row => row.id)]);
        const replies = new Map(answers.rows.map(row => [String(row.reply_to_message_id), row]));
        for (const row of users.rows) {
          const answer = row.id === messageId ? undefined : replies.get(String(row.id));
          for (const item of [message(row), ...(answer ? [message(answer)] : [])]) {
            bytes += Buffer.byteLength(JSON.stringify(item)) + (messages.length ? 1 : 0);
            if (bytes > EXECUTION_HISTORY_MAX_BYTES) throw new ChatError(413, "INVALID_REQUEST");
            messages.push(item);
          }
        }
        cursor = users.rows.at(-1)!.position;
      }
      return ExecutionContext.parse({ sessionId: id, messageId, messages, truncated: false,
        ...(messages.some(m=>m.attachments?.length)?{attachmentScope:attachmentScope(actor)}:{}),
        binding });
    });
  }
  async appendAssistant(actor: Principal, id: string, input: unknown) {
    const data = AssistantResult.parse(input);
    if (!data.output.isWellFormed() || data.output.includes("\0")) throw new ChatError(400, "INVALID_REQUEST");
    return this.db.transaction(async tx => {
      await this.own(tx, actor, id, true);
      const parent = await tx.query("SELECT id FROM chat.conversation_messages WHERE id=$1 AND session_id=$2 AND role='user'", [data.messageId, id]);
      if (!parent.rows[0]) throw new ChatError(404, "NOT_FOUND");
      const requestHash = hash(data);
      const inserted = await tx.query("INSERT INTO chat.conversation_messages(id,session_id,tenant_id,owner_uid,role,content,request_hash,run_id,reply_to_message_id) " +
        "VALUES($1,$2,$3,$4,'assistant',$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING *",
        [uuid(), id, actor.tenantId, actor.uid, data.output, requestHash, data.runId, data.messageId]);
      if (inserted.rows[0]) {
        await this.audit(tx, actor, id, String(inserted.rows[0].id), "assistant.projected", { runId: data.runId });
        return message(inserted.rows[0]);
      }
      const old = await tx.query("SELECT * FROM chat.conversation_messages WHERE run_id=$1 AND session_id=$2 AND tenant_id=$3 AND owner_uid=$4",
        [data.runId, id, actor.tenantId, actor.uid]);
      if (!old.rows[0] || old.rows[0].request_hash !== requestHash) throw new ChatError(409, "IDEMPOTENCY_CONFLICT");
      // 不产生用户接受事件，因此不会递归创建新的运行。
      return message(old.rows[0]);
    });
  }
  private async event(tx: Sql, actor: Principal, id: string, subjectId: string,
    eventType: "conversation.created.v1" | "conversation.message.accepted.v1", traceId: string, definitionId?: string) {
    await this.audit(tx, actor, id, subjectId, eventType === "conversation.created.v1" ? "session.created" : "message.accepted");
    const envelope = {
      eventId: uuid(), eventType, occurredAt: new Date().toISOString(),
      producer: "dsh-agent-chat", tenantId: actor.tenantId, ownerUid: actor.uid,
      sessionId: id, subjectId, traceId, ...(traceparent() ? { traceparent: traceparent() } : {}),
      payload: eventType === "conversation.created.v1" ? { sessionId: id } : { messageId: subjectId },
    };
    await tx.query("INSERT INTO chat.conversation_outbox(event_id,session_id,subject,envelope) VALUES($1,$2,$3,$4)",
      [envelope.eventId, id, "agent.events." + actor.tenantId + "." + actor.uid + "." + id, JSON.stringify(envelope)]);
    if (eventType === "conversation.message.accepted.v1") {
      const command = { ...envelope, eventId: uuid(), payload: { messageId: subjectId, definitionId } };
      await tx.query("INSERT INTO chat.conversation_outbox(event_id,session_id,subject,envelope) VALUES($1,$2,$3,$4)",
        [command.eventId, id, runRequestSubject(id, this.runRequestShards), JSON.stringify(command)]);
    }
  }
  async create(actor: Principal, title: string, key: string, traceId: string, selection?: DefinitionReference, projectId?: string) {
    const definition = selection === undefined ? undefined : DefinitionReference.parse(selection);
    const requestHash = hash({ title, ...(definition ? { definition } : {}), ...(projectId ? { projectId } : {}) });
    // 已成功的幂等重放不依赖定义中心或工作区在线，也不会切换已绑定版本。
    const prior = await this.db.query(
      "SELECT * FROM chat.conversations WHERE tenant_id=$1 AND owner_uid=$2 AND idempotency_key=$3",
      [actor.tenantId, actor.uid, key]);
    if (prior.rows[0]) {
      if (prior.rows[0].request_hash !== requestHash) throw new ChatError(409, "IDEMPOTENCY_CONFLICT");
      return session(prior.rows[0]);
    }
    const binding = await this.binding(actor, definition, projectId);
    return this.db.transaction(async tx => {
      const { rows } = await tx.query(
        "INSERT INTO chat.conversations(id,tenant_id,owner_uid,title,agent_definition_id,agent_definition_version," +
        "idempotency_key,request_hash,workspace_id,project_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) " +
        "ON CONFLICT(tenant_id,owner_uid,idempotency_key) DO NOTHING RETURNING *",
        [uuid(), actor.tenantId, actor.uid, title, binding.agentDefinitionId, binding.agentDefinitionVersion, key, requestHash, binding.workspaceId, projectId ?? null]);
      if (rows[0]) {
        await this.event(tx, actor, String(rows[0].id), String(rows[0].id), "conversation.created.v1", traceId);
        return session(rows[0]);
      }
      const existing = await tx.query(
        "SELECT * FROM chat.conversations WHERE tenant_id=$1 AND owner_uid=$2 AND idempotency_key=$3",
        [actor.tenantId, actor.uid, key]);
      const row = existing.rows[0]!;
      if (row.request_hash !== requestHash) throw new ChatError(409, "IDEMPOTENCY_CONFLICT");
      return session(row);
    });
  }
  async start(actor: Principal, input: unknown, key: string, traceId: string) {
    const data = StartConversation.parse(input);
    // Distinct operation hash prevents collision with the legacy explicit empty-session API.
    const requestHash = hash({ operation: "start", ...data });
    const replay = async (tx: Sql, row: Record<string, unknown>) => {
      if (row.request_hash !== requestHash) throw new ChatError(409, "IDEMPOTENCY_CONFLICT");
      const first = (await tx.query("SELECT * FROM chat.conversation_messages WHERE session_id=$1 AND tenant_id=$2 AND owner_uid=$3 AND idempotency_key=$4",
        [row.id, actor.tenantId, actor.uid, key])).rows[0];
      if (!first || first.role !== "user" || first.request_hash !== hash({ content: data.content,...(data.attachmentIds?.length?{attachmentIds:data.attachmentIds}:{}) })) throw new ChatError(409, "INVALID_STATE");
      return { session: session(row), message: message(first) };
    };
    const prior = (await this.db.query("SELECT * FROM chat.conversations WHERE tenant_id=$1 AND owner_uid=$2 AND idempotency_key=$3",
      [actor.tenantId, actor.uid, key])).rows[0];
    if (prior) return replay(this.db, prior);
    // Check downstream queue backpressure before provisioning or opening write transaction.
    this.checkBroker?.();
    await this.checkQueueBackpressure?.(actor);
    // Provisioning is idempotent per user and stays outside the chat transaction / row locks.
    const binding = await this.binding(actor, data.definition, data.projectId);
    return this.db.transaction(async tx => {
      const row = (await tx.query(
        "INSERT INTO chat.conversations(id,tenant_id,owner_uid,title,agent_definition_id,agent_definition_version," +
        "idempotency_key,request_hash,workspace_id,project_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) " +
        "ON CONFLICT(tenant_id,owner_uid,idempotency_key) DO NOTHING RETURNING *",
        [uuid(), actor.tenantId, actor.uid, data.title, binding.agentDefinitionId, binding.agentDefinitionVersion, key, requestHash, binding.workspaceId, data.projectId ?? null])).rows[0];
      if (!row) {
        const existing = (await tx.query("SELECT * FROM chat.conversations WHERE tenant_id=$1 AND owner_uid=$2 AND idempotency_key=$3",
          [actor.tenantId, actor.uid, key])).rows[0]!;
        return replay(tx, existing);
      }
      const id = String(row.id);
      await this.event(tx, actor, id, id, "conversation.created.v1", traceId);
      const first = await this.sendInTransaction(tx, actor, id, data.content, key, traceId, data.attachmentIds, true);
      return { session: session(row), message: first };
    });
  }
  async upgrade(actor: Principal, id: string) {
    return this.db.transaction(async tx => {
      const current = session(await this.own(tx, actor, id, true));
      if (current.archived) throw new ChatError(409, "INVALID_STATE");
      return this.plan(tx, actor, current);
    });
  }

  // Caller holds the conversation lock. No new message or projection can interleave.
  private async plan(tx: Sql, actor: Principal, current: Session): Promise<SessionUpgrade> {
    if (!this.upgrades) throw new ChatError(503, "DEPENDENCY_UNAVAILABLE");
    const ref = { id: current.agentDefinitionId, version: current.agentDefinitionVersion };
    const candidate = await this.upgrades.candidate(actor, ref);
    if (candidate.definitionId !== ref.id || candidate.fromVersion !== ref.version || candidate.targetVersion < ref.version)
      throw new ChatError(503, "DEPENDENCY_UNAVAILABLE");
    let idle: boolean | null = null;
    if (candidate.targetVersion > ref.version) {
      // A published outbox row isn't evidence that Run Control has consumed it.
      // Compare all accepted IDs with the monotonic set of settled IDs, without a page limit.
      const { rows } = await tx.query(
        "SELECT encode(sha256(convert_to(string_agg(id::text,'' ORDER BY id),'UTF8')),'hex') AS digest " +
        "FROM chat.conversation_messages WHERE session_id=$1 AND role='user'", [current.id]);
      const digest = rows[0]!.digest;
      idle = digest === null || digest === (await this.upgrades.settled(actor, current.id)).digest;
    }
    return { ...candidate, sessionId: current.id, idle };
  }

  private async chooseVersion(tx: Sql, actor: Principal, current: Session, choice?: VersionChoice) {
    // Legacy embedded repositories without service clients can only retain their binding.
    if (!this.upgrades && !choice) return current.agentDefinitionVersion;
    const plan = await this.plan(tx, actor, current);
    if (choice) {
      const { action, ...expected } = choice;
      if (!isDeepStrictEqual(expected, plan) || (action === "upgrade" && plan.idle !== true))
        throw new ChatError(409, "VERSION_CONFLICT");
    }
    if (!plan.idle || (choice ? choice.action === "keep" : !plan.compatible)) return current.agentDefinitionVersion;

    // Freeze legacy rows from mixed-version writers before advancing the session.
    await tx.query("UPDATE chat.conversation_messages SET agent_definition_version=$2 " +
      "WHERE session_id=$1 AND role='user' AND agent_definition_version IS NULL", [current.id, plan.fromVersion]);
    const latest = await this.upgrades!.candidate(actor, { id: plan.definitionId, version: plan.fromVersion });
    if (!isDeepStrictEqual({ ...latest, sessionId: current.id, idle: true }, plan))
      throw new ChatError(409, "VERSION_CONFLICT");
    const updated = await tx.query("UPDATE chat.conversations SET agent_definition_version=$2, revision=revision+1 " +
      "WHERE id=$1 AND agent_definition_version=$3 AND agent_definition_version<$2 RETURNING revision",
      [current.id, plan.targetVersion, plan.fromVersion]);
    if (!updated.rows.length) throw new ChatError(409, "VERSION_CONFLICT");
    await this.audit(tx, actor, current.id, current.id, "session.updated", {
      revision: Number(updated.rows[0]!.revision), archived: false,
    });
    return plan.targetVersion;
  }

  async send(actor: Principal, id: string, content: string, key: string, traceId: string, attachmentIds?: string[], choice?: VersionChoice) {
    // Allow idempotent replays through even when downstream queue backpressure is active.
    if (this.checkQueueBackpressure) {
      const prior = await this.db.query(
        "SELECT 1 FROM chat.conversation_messages WHERE session_id=$1 AND tenant_id=$2 AND owner_uid=$3 AND idempotency_key=$4",
        [id, actor.tenantId, actor.uid, key],
      );
      if (!prior.rows[0]) {
        await this.checkQueueBackpressure(actor);
      }
    }
    return this.db.transaction(tx => this.sendInTransaction(tx, actor, id, content, key, traceId, attachmentIds, false, choice));
  }
  private async sendInTransaction(tx: Sql, actor: Principal, id: string, content: string, key: string, traceId: string,
    attachmentIds?: string[], first = false, choice?: VersionChoice) {
      const conversation = await this.own(tx, actor, id, true);
      const requestHash = hash({ content, ...(attachmentIds?.length ? { attachmentIds } : {}), ...(choice ? { versionChoice: choice } : {}) });
      const old = await tx.query(
        "SELECT * FROM chat.conversation_messages WHERE session_id=$1 AND tenant_id=$2 AND owner_uid=$3 AND idempotency_key=$4",
        [id, actor.tenantId, actor.uid, key]);
      if (old.rows[0]) {
        if (old.rows[0].request_hash !== requestHash) throw new ChatError(409, "IDEMPOTENCY_CONFLICT");
        return message(old.rows[0]);
      }
      // 归档阻止新消息，已经接受的消息重放、在途回答投影和历史读取继续有效。
      if (conversation.archived) throw new ChatError(409, "INVALID_STATE");
      this.checkBroker?.();
      const version = first ? Number(conversation.agent_definition_version)
        : await this.chooseVersion(tx, actor, session(conversation), choice);
      await admitMessage(tx,actor,id,this.admission);
      const attachments=attachmentIds?.length?await resolveAttachments(tx,actor,attachmentIds):[];
      const { rows } = await tx.query(
        "INSERT INTO chat.conversation_messages(id,session_id,tenant_id,owner_uid,role,content,idempotency_key,request_hash,attachments,agent_definition_version) " +
        "VALUES($1,$2,$3,$4,'user',$5,$6,$7,$8,$9) RETURNING *",
        [uuid(), id, actor.tenantId, actor.uid, content, key, requestHash, JSON.stringify(attachments), version]);
      for(const attachment of attachments)await tx.query("INSERT INTO chat.message_attachments(session_id,message_id,attachment_id) VALUES($1,$2,$3)",[id,rows[0]!.id,attachment.id]);
      await this.event(tx, actor, id, String(rows[0]!.id), "conversation.message.accepted.v1", traceId, String(conversation.agent_definition_id));
      return message(rows[0]!);
  }
  async publishBatch(publish: (subject: string, event: PublicEvent) => Promise<void>) {
    // 与消息写入共用会话行锁；使用独立后台连接池防止发布突发阻塞前台读写。
    return this.bgDb.transaction(async tx => {
      const chosen = await tx.query(
        "SELECT c.id FROM chat.conversations c WHERE EXISTS " +
        "(SELECT 1 FROM chat.conversation_outbox o WHERE o.session_id=c.id AND o.published_at IS NULL) " +
        "ORDER BY c.id FOR UPDATE OF c SKIP LOCKED LIMIT 1");
      if (!chosen.rows[0]) return 0;
      const events = await tx.query(
        "SELECT * FROM chat.conversation_outbox WHERE session_id=$1 AND published_at IS NULL ORDER BY sequence LIMIT 50",
        [chosen.rows[0].id]);
      for (const row of events.rows) {
        await publish(String(row.subject), row.envelope as PublicEvent);
        await tx.query("UPDATE chat.conversation_outbox SET published_at=now() WHERE event_id=$1", [row.event_id]);
      }
      return events.rows.length;
    });
  }
  private async audit(tx: Sql, actor: Principal, sessionId: string, subjectId: string, action: ChatAuditRecord["action"], extra: Partial<Pick<ChatAuditRecord, "revision" | "archived" | "runId">> = {}) {
    await enqueueAudit(tx, { eventId: uuid(), occurredAt: new Date().toISOString(), producer: "dsh-agent-chat",
      tenantId: actor.tenantId, ownerUid: actor.uid, sessionId, subjectId, action, ...extra });
  }
  publishAuditBatch(deliver: (record: ChatAuditRecord) => Promise<void>) { return publishAuditBatch(this.bgDb, deliver); }
  async metrics(): Promise<Record<string, number>> {
    const row = (await this.db.query("SELECT " +
      "(SELECT count(*) FROM chat.audit_outbox WHERE delivered_at IS NULL) AS audit_pending," +
      "(SELECT COALESCE(GREATEST(EXTRACT(EPOCH FROM clock_timestamp()-min(created_at)),0),0) FROM chat.audit_outbox WHERE delivered_at IS NULL) AS audit_oldest_age_seconds," +
      "(SELECT COALESCE(max(attempts),0) FROM chat.audit_outbox WHERE delivered_at IS NULL) AS audit_max_attempts," +
      "(SELECT count(*) FROM chat.conversation_outbox WHERE published_at IS NULL) AS events_pending," +
      "(SELECT COALESCE(GREATEST(EXTRACT(EPOCH FROM clock_timestamp()-min(created_at)),0),0) FROM chat.conversation_outbox WHERE published_at IS NULL) AS events_oldest_age_seconds")).rows[0]!;
    return Object.fromEntries(Object.entries(row).map(([key,value]) => [key, Number(value)]));
  }
}
