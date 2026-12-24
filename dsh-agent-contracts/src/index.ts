import {ObjectPolicy,ObjectOperation,ObjectResult} from "./objects.js";
export * from "./objects.js";
import { ApplicationPolicy, StepAccess, canSearchTeaching } from "./application.js";
export * from "./application.js";
import { TeachingOperation, TeachingResult } from "./teaching.js";
export * from "./teaching.js";
import { MemoryPolicy, MemoryEntry, MemoryOperation, MemoryResult } from "./memory.js";
export * from "./memory.js";
import { z } from "zod";
import { PptWorkflow, PptWorkflowResult } from "./ppt-workflow.js";
import { HTML_COURSEWARE_MEDIA_TYPE, CoursewareBuild, CoursewareBuildResult } from "./html-courseware.js";
export * from "./ppt-workflow.js";
export * from "./html-courseware.js";
export * from "./sharding.js";
export * from "./keyring.js";

export const QueueCapacitySnapshot = z.object({
  queuedTotal: z.number().int().nonnegative(),
  queuedTenant: z.number().int().nonnegative(),
  activeTotal: z.number().int().nonnegative(),
  maxActive: z.number().int().positive(),
}).strict();
export type QueueCapacitySnapshot = z.infer<typeof QueueCapacitySnapshot>;

// Protocol transport protections, not model context/output token limits.
export const MODEL_OUTPUT_MAX_CHARS = 4 * 1024 * 1024;
export const MODEL_OUTPUT_MAX_JSON_BYTES = MODEL_OUTPUT_MAX_CHARS * 6 + 65536;
export const MODEL_MAX_OUTPUT_TOKENS = 393_216;

// 协议包只定义线上的数据格式，不包含认证、数据库或服务调用实现。
export const IdentityId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const ResourceId = z.uuid();
export const Principal = z.object({
  uid: IdentityId,
  tenantId: IdentityId,
  roles: z.array(z.string().max(80)).max(100),
}).strict();
export type Principal = z.infer<typeof Principal>;
const QuotaReference = z.object({ runId: ResourceId, actor: Principal }).strict();
export const QuotaClose = QuotaReference.extend({ expectedCalls: z.number().int().min(0).max(50).optional() });
export const QuotaReserve = QuotaReference.extend({ outputTokenBudget: z.number().int().positive().max(50 * MODEL_MAX_OUTPUT_TOKENS), deadlineAt: z.iso.datetime(),
  billingModel: z.object({ provider: z.literal("deepseek-official"), name: IdentityId }).strict().optional() });
// 金额及积分最多六位小数；线上使用字符串，计算使用整数微单位。
export const FixedDecimal = z.string().regex(/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/);
export const PricingPolicy = z.object({ id: ResourceId, provider: z.literal("deepseek-official"), model: IdentityId,
  currency: z.literal("CNY"), inputPerMillion: FixedDecimal, cacheReadPerMillion: FixedDecimal, outputPerMillion: FixedDecimal,
  pointsPerYuan: FixedDecimal.refine(v => /[1-9]/.test(v), "Positive rate required"),
  reservePointsPerRun: FixedDecimal.refine(v => /[1-9]/.test(v), "Positive hold required") }).strict();
export type PricingPolicy = z.infer<typeof PricingPolicy>;
const FixedBalance = z.string().regex(/^(0|[1-9][0-9]*)\.[0-9]{6}$/);
export const PointsBalance = z.object({ balance: FixedBalance, held: FixedBalance, available: FixedBalance,
  billingEnabled: z.boolean(), pendingRuns: z.number().int().nonnegative() }).strict();
export const PointsLedgerPage = z.object({ items: z.array(z.object({ id: ResourceId, kind: z.enum(["grant","allocate","charge"]),
  delta: z.string().regex(/^-?(0|[1-9][0-9]*)\.[0-9]{6}$/), createdAt: z.iso.datetime(), runId: ResourceId.nullable(),
  attempt: z.number().int().positive().nullable(), call: z.number().int().min(1).max(50).nullable(),
  amountCny: FixedBalance.nullable(), pricingId: ResourceId.nullable() }).strict()), nextCursor: ResourceId.nullable() }).strict();
export const QuotaUsage = z.object({ active: z.number().int().nonnegative(), reservedOutputTokensToday: z.number().int().nonnegative(),
  activeLimit: z.number().int().positive(), dailyOutputTokenLimit: z.number().int().positive(), tokenLimitsEnabled: z.boolean().default(true), accounting: z.literal("conservative-reservation") }).strict();
export type QuotaUsage = z.infer<typeof QuotaUsage>;
// DSH 输入词元、缓存读取与缓存写入互斥；推理词元属于输出，不重复相加。
const TokenCount = z.number().int().min(0).max(1_000_000_000);
export const ModelTokens = z.object({
  inputTokens: TokenCount,
  outputTokens: TokenCount,
  cacheReadTokens: TokenCount.optional(),
  cacheWriteTokens: TokenCount.optional(),
  reasoningTokens: TokenCount.optional(),
}).strict()
  .refine(v => v.reasoningTokens === undefined || v.reasoningTokens <= v.outputTokens, "Invalid reasoning count");
export type ModelTokens = z.infer<typeof ModelTokens>;
export const ImageUsage = z.object({
  provider: z.string().min(1).max(64),
  model: z.string().min(1).max(128),
  endpoint: z.enum(["generations", "edits", "multimodal"]),
  imagesGenerated: z.number().int().positive(),
  referenceImages: z.number().int().nonnegative(),
  size: z.string().min(1).max(32),
  inputTokens: TokenCount.optional(),
  outputTokens: TokenCount.optional(),
  totalTokens: TokenCount.optional(),
  durationMs: z.number().int().nonnegative(),
}).strict();
export type ImageUsage = z.infer<typeof ImageUsage>;
export const ModelCallReport = z.discriminatedUnion("phase", [
  z.object({ call: z.number().int().min(1).max(50), phase: z.literal("started") }).strict(),
  z.object({ call: z.number().int().min(1).max(50), phase: z.literal("finished"), tokens: ModelTokens.nullable() }).strict(),
]);
export type ModelCallReport = z.infer<typeof ModelCallReport>;
export const ModelUsageEvent = z.object({ eventId: ResourceId, runId: ResourceId, attempt: z.number().int().positive(),
  actor: Principal, provider: z.literal("deepseek-official"), model: IdentityId, startedAt: z.iso.datetime(),
  report: ModelCallReport }).strict();
export const ModelUsageQuery = z.object({ day: z.iso.date().optional() }).strict();
const DecimalCount = z.string().regex(/^(0|[1-9][0-9]*)$/);
export const ModelUsageSummary = z.object({ day: z.iso.date(), accounting: z.literal("provider-reported"),
  startedCalls: z.number().int().nonnegative(), reportedCalls: z.number().int().nonnegative(),
  unknownCalls: z.number().int().nonnegative(), pendingCalls: z.number().int().nonnegative(),
  inputTokens: DecimalCount, outputTokens: DecimalCount, cacheReadTokens: DecimalCount, reasoningTokens: DecimalCount,
  cacheReadReportedCalls: z.number().int().nonnegative(), reasoningReportedCalls: z.number().int().nonnegative(),
  cacheWriteTokens: DecimalCount.optional(), cacheWriteReportedCalls: z.number().int().nonnegative().optional(),
}).strict();
export const RunAuditRecord = z.object({ eventId: ResourceId, occurredAt: z.iso.datetime(), producer: z.literal("dsh-agent-run-control"),
  tenantId: IdentityId, ownerUid: IdentityId, runId: ResourceId, sessionId: ResourceId,
  action: z.enum(["run.accepted", "run.started", "run.completed", "run.failed", "run.canceled"]) }).strict();
export type RunAuditRecord = z.infer<typeof RunAuditRecord>;
export const ChatAuditRecord = z.object({ eventId: ResourceId, occurredAt: z.iso.datetime(), producer: z.literal("dsh-agent-chat"),
  tenantId: IdentityId, ownerUid: IdentityId, sessionId: ResourceId, subjectId: ResourceId,
  action: z.enum(["session.created", "session.updated", "message.accepted", "assistant.projected"]),
  revision: z.number().int().positive().optional(), archived: z.boolean().optional(), runId: ResourceId.optional() }).strict();
export type ChatAuditRecord = z.infer<typeof ChatAuditRecord>;
export const WorkspaceAuditRecord = z.object({ eventId: ResourceId, occurredAt: z.iso.datetime(), producer: z.literal("dsh-agent-workspace"),
  tenantId: IdentityId, ownerUid: IdentityId, workspaceId: ResourceId,
  action: z.enum(["workspace.created", "file.written", "file.deleted"]),
  version: ResourceId.optional(), previousVersion: ResourceId.optional(), sizeBytes: z.number().int().nonnegative().optional() }).strict();
export type WorkspaceAuditRecord = z.infer<typeof WorkspaceAuditRecord>;
export const AuditRecord = z.discriminatedUnion("producer", [RunAuditRecord, ChatAuditRecord, WorkspaceAuditRecord]);
export const AuditProducer = z.enum(["dsh-agent-run-control", "dsh-agent-chat", "dsh-agent-workspace"]);
export type AuditProducer = z.infer<typeof AuditProducer>;
export type AuditRecord = z.infer<typeof AuditRecord>;
export const AuditPage = z.object({ items: z.array(AuditRecord), nextCursor: ResourceId.nullable() }).strict();
export const DefinitionReference = z.object({ id: IdentityId, version: z.number().int().positive() }).strict();
export type DefinitionReference = z.infer<typeof DefinitionReference>;
export const CreateProject = z.object({ name: z.string().trim().min(1).max(100), description: z.string().max(1000).default("") }).strict();
export const UpdateProject = z.object({ name: CreateProject.shape.name.optional(), description: z.string().max(1000).optional(), expectedRevision: z.number().int().positive() }).strict()
  .refine(value => value.name !== undefined || value.description !== undefined, "At least one change required");
export const Project = z.object({ id: ResourceId, name: z.string(), description: z.string(), workspaceId: ResourceId,
  revision: z.number().int().positive(), createdAt: z.string(), updatedAt: z.string() }).strict();
export type Project = z.infer<typeof Project>;
export const ProjectPage = z.object({ items: z.array(Project), nextCursor: ResourceId.nullable() }).strict();
export const CreateSession = z.object({
  title: z.string().trim().min(1).max(200),
  definition: DefinitionReference.optional(),
  projectId: ResourceId.optional(),
}).strict();
export const UpdateSession = z.object({ expectedRevision: z.number().int().positive(), title: z.string().trim().min(1).max(200).optional(), archived: z.boolean().optional() }).strict()
  .refine(value => value.title !== undefined || value.archived !== undefined, "At least one change required");
export const NativeImageRef = z.object({attachmentId:z.string().regex(/^sha256:[a-f0-9]{64}$/),
  mediaType:z.enum(["image/png","image/jpeg","image/webp","image/gif"]),bytes:z.number().int().positive().max(4*1024*1024),
  width:z.number().int().positive(),height:z.number().int().positive(),name:z.string().max(255).optional(),
  originalDimensions:z.object({width:z.number().int().positive(),height:z.number().int().positive()}).strict().optional()}).strict();

export const DocumentTypes={
  pdf:"application/pdf",docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt:"text/plain",md:"text/markdown",csv:"text/csv",json:"application/json",
} as const;
export const NativeFileRef=z.object({attachmentId:z.string().regex(/^sha256:[a-f0-9]{64}$/),
  name:z.string().min(1).max(255),bytes:z.number().int().positive()}).strict();
const attachmentShape={id:ResourceId,image:NativeImageRef.optional(),file:NativeFileRef.optional(),
  mediaType:z.enum(Object.values(DocumentTypes)).optional(),expiresAt:z.iso.datetime().nullable().optional()};
const validAttachment=(a:{image?:unknown;file?:unknown;mediaType?:unknown})=>
  !!a.image!==!!a.file && (!!a.file===!!a.mediaType);
export const UploadedAttachment=z.object(attachmentShape).strict().refine(validAttachment,"Exactly one image or document is required");
export const AttachmentIds=z.array(ResourceId).max(4).refine(ids=>new Set(ids).size===ids.length);
export const ImageUpload=z.object({mediaType:NativeImageRef.shape.mediaType,name:z.string().min(1).max(255),
  data:z.string().min(4).max(Math.ceil(4*1024*1024/3)*4)}).strict();
export const AttachmentUpload=z.object({mediaType:z.string().max(150).default(""),
  name:z.string().min(1).max(255).refine(name=>!/[\\/\u0000-\u001f\u007f]/.test(name)),
  data:z.string().min(4)}).strict();
export const AttachmentPage=z.object({items:z.array(UploadedAttachment).max(100),nextCursor:ResourceId.nullable()}).strict();
export const AttachmentConfig=z.object({enabled:z.boolean(),maxFileBytes:z.number().int(),maxPerMessage:z.number().int(),mediaTypes:z.array(z.string()),
  retentionSeconds:z.number().int().nonnegative().optional(),
  maxDocumentBytes:z.number().int().positive().nullable().optional(),documentExtensions:z.array(z.string()).optional()}).strict();
export const AttachmentBytes=z.object({...attachmentShape,dataBase64:z.string()}).strict().refine(validAttachment);
// Fastify requires a positive bodyLimit; no platform document-size ceiling.
export const UPLOAD_JSON_MAX_BYTES=Number.MAX_SAFE_INTEGER;
export const UpgradeCandidate = z.object({
  definitionId: IdentityId, fromVersion: DefinitionReference.shape.version, targetVersion: DefinitionReference.shape.version,
  compatible: z.boolean(),
}).strict();
export type UpgradeCandidate = z.infer<typeof UpgradeCandidate>;
export const SessionUpgrade = UpgradeCandidate.extend({ sessionId: ResourceId, idle: z.boolean().nullable() }).strict();
export type SessionUpgrade = z.infer<typeof SessionUpgrade>;
export const VersionChoice = SessionUpgrade.extend({ action: z.enum(["upgrade", "keep"]) }).strict();
export type VersionChoice = z.infer<typeof VersionChoice>;
export const SettledMessages = z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).strict();
export const SendMessage = z.object({
  versionChoice: VersionChoice.optional(),
  content: z.string().trim().min(1).max(MODEL_OUTPUT_MAX_CHARS),
  attachmentIds:AttachmentIds.optional(),
}).strict();
export const StartConversation = CreateSession.extend({ taskId:ResourceId.optional(), content: SendMessage.shape.content,attachmentIds:AttachmentIds.optional() }).strict();
export type StartConversation = z.infer<typeof StartConversation>;
export const IdempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
export const Session = z.object({
  id: ResourceId,
  title: z.string(),
  agentDefinitionId: z.string(),
  agentDefinitionVersion: z.number().int().positive(),
  workspaceId: ResourceId.nullable(),
  projectId: ResourceId.optional(),
  archived: z.boolean().default(false), revision: z.number().int().positive().default(1),
  createdAt: z.string(),
}).strict();
export type Session = z.infer<typeof Session>;
export const Message = z.object({
  attachments:z.array(UploadedAttachment).max(4).optional(),
  id: ResourceId,
  sessionId: ResourceId,
  role: z.enum(["user", "assistant"]),
  runId: ResourceId.optional(),
  replyToMessageId: ResourceId.optional(),
  content: z.string(),
  createdAt: z.string(),
}).strict();
export type Message = z.infer<typeof Message>;
export const StartedConversation = z.object({ session: Session, message: Message }).strict();
export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  after: ResourceId.optional(),
}).strict();
export const SessionListQuery = PageQuery.extend({ projectId: ResourceId.optional() }).strict();
export const SessionPage = z.object({
  items: z.array(Session), nextCursor: ResourceId.nullable(),
});
export const MessagePage = z.object({
  items: z.array(Message), nextCursor: ResourceId.nullable(),
});
export const Subscription = z.object({
  token: z.string(),
  expiresAt: z.number().int(),
  endpoint: z.string(),
});
export const ErrorCode = z.enum([
  "UNAUTHENTICATED", "NOT_FOUND", "INVALID_REQUEST", "IDEMPOTENCY_CONFLICT",
  "DEPENDENCY_UNAVAILABLE", "STORAGE_FULL", "ATTACHMENT_EXPIRED", "INTERNAL_ERROR", "TOO_MANY_CONNECTIONS", "CURSOR_EXPIRED",
  "VERSION_CONFLICT", "QUOTA_EXCEEDED", "FORBIDDEN", "LEASE_LOST", "INVALID_STATE", "SKILL_NAME_CONFLICT",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;
export const ErrorEnvelope = z.object({
  error: z.object({ code: ErrorCode, message: z.string(), requestId: z.string() }),
});
const eventBase = {
  eventId: ResourceId,
  occurredAt: z.string(),
  producer: z.string(),
  tenantId: IdentityId,
  ownerUid: IdentityId,
  sessionId: ResourceId,
  subjectId: ResourceId,
  traceId: z.string(),
  traceparent: z.string().regex(/^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-0[01]$/).optional(),
};
export const AgentTool = z.enum(["project.objects","teaching.design", "workspace.list", "workspace.read", "workspace.write", "knowledge.search", "presentation.export", "presentation.create", "image.generate", "image.inspect", "ppt.workflow", "courseware.build"]);
// 原生内存技能加载器仅用于进度展示，不授予远程工具调用权限。
export const RuntimeTool = z.union([AgentTool, z.literal("skill"), z.literal("skill.resource"),z.literal("attachment.read"),z.literal("memory")]);
export const KnowledgeWarning = z.enum(["KNOWLEDGE_SOURCES_FILTERED", "KNOWLEDGE_FORBIDDEN", "KNOWLEDGE_UNAVAILABLE", "KNOWLEDGE_INVALID_REQUEST"]);
// 公共事件使用白名单字段；上游额外字段（工具参数、内部路径、密钥等）会被剔除。
const previewFields = {
  sequence: z.number().int().positive().safe(), call: z.number().int().min(1).max(50),
  offset: z.number().int().nonnegative().safe(), checkpoint: z.boolean(),
  text: z.string().min(1).max(16384).refine(t => t.isWellFormed() && !t.includes("\0")),
};
export const PublicEvent = z.discriminatedUnion("eventType", [
  z.object({ ...eventBase, eventType: z.literal("run.status.v1"), payload: z.object({
    runId: ResourceId, messageId: ResourceId, attempt: z.number().int().nonnegative(),
    phase: z.enum(["queued", "preparing", "waiting_model", "retrying_model", "tool", "workflow", "warning"]),
    code: KnowledgeWarning.optional(),
    stepState: z.enum(["running", "skipped", "succeeded"]).optional(),
    call: z.number().int().positive().optional(), stepId: z.string().optional(),
    tool: RuntimeTool.optional(),
    retry: z.number().int().min(1).max(5).optional(), maxRetries: z.number().int().min(1).max(5).optional(),
    delayMs: z.number().int().min(0).max(10_000).optional(),
  }) }),
  z.object({ ...eventBase, eventType: z.literal("run.output.preview.v2"), payload: z.object({
    runId: ResourceId, messageId: ResourceId, attempt: z.number().int().positive(), stepId: IdentityId.optional(), ...previewFields,
  }) }),
  z.object({ ...eventBase, eventType: z.literal("workspace.summary.changed.v1"), payload: z.object({}) }),
  z.object({ ...eventBase, eventType: z.literal("run.panel.changed.v1"), payload: z.object({
    runId: ResourceId, messageId: ResourceId, attempt: z.number().int().positive(), panel: z.enum(["skills","files"]),
  }) }),
  z.object({ ...eventBase, eventType: z.literal("run.output.preview.v1"), payload: z.object({
    runId: ResourceId, messageId: ResourceId, attempt: z.number().int().positive(),
    sequence: z.number().int().positive(), call: z.number().int().positive(),
    stepId: z.string().optional(), text: z.string().max(4096),
  }) }),
  z.object({ ...eventBase, eventType: z.literal("run.output.snapshot.v1"), payload: z.object({
    runId: ResourceId, messageId: ResourceId, attempt: z.number().int().positive(), text: z.string().max(32_000).nullable(),
  }) }),
  z.object({ ...eventBase, eventType: z.literal("conversation.created.v1"),
    payload: z.object({ sessionId: ResourceId }) }),
  z.object({ ...eventBase, eventType: z.literal("conversation.message.accepted.v1"),
    payload: z.object({ messageId: ResourceId }) }),
  z.object({ ...eventBase, eventType: z.literal("run.output.delta.v1"),
    payload: z.object({ runId: ResourceId, text: z.string().max(32_000) }) }),
  z.object({ ...eventBase, eventType: z.enum(["run.completed.v1", "run.failed.v1", "run.canceled.v1"]),
    payload: z.object({ runId: ResourceId }) }),
]);
export type PublicEvent = z.infer<typeof PublicEvent>;

// 路径是虚拟键，不是宿主路径；拒绝点段、编码分隔符、盘符及控制字符。
export { WorkspacePath } from "./workspace-path.js";
import { WorkspacePath } from "./workspace-path.js";
export const Workspace = z.object({
  id: ResourceId, directoryName: IdentityId, usedBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(), createdAt: z.string(),
  projectId: ResourceId.optional(),
}).strict();
export type Workspace = z.infer<typeof Workspace>;
export const FileMetadata = z.object({
  path: WorkspacePath, version: ResourceId, sizeBytes: z.number().int().nonnegative(),
  updatedAt: z.string(), mediaType: z.enum(["application/vnd.openxmlformats-officedocument.presentationml.presentation", "image/png", HTML_COURSEWARE_MEDIA_TYPE]).optional(),
}).strict();
export type FileMetadata = z.infer<typeof FileMetadata>;
export const TextFile = FileMetadata.extend({ content: z.string() });
export const WriteTextFile = z.object({
  path: WorkspacePath, content: z.string(), expectedVersion: ResourceId.nullable(),
}).strict();
export const FileQuery = z.object({ path: WorkspacePath }).strict();
export const DeleteFileQuery = FileQuery.extend({ expectedVersion: ResourceId });
export const DeleteFileResult = z.object({ deleted: z.literal(true) }).strict();
export const FileListQuery = z.object({
  prefix: WorkspacePath.optional(), after: WorkspacePath.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).strict();
export const FilePage = z.object({ items: z.array(FileMetadata), nextCursor: WorkspacePath.nullable() }).strict();
export const SessionFileQuery = FileListQuery.omit({ prefix: true }).strict();
export const FileSummaryView = z.object({state:z.enum(["pending","running","ready","failed","unsupported"]),
  text:z.string().max(600).nullable(),partial:z.boolean()}).strict();
export const SessionFile = z.object({path:WorkspacePath,lastVersion:ResourceId,lastRunId:ResourceId,
  updatedAt:z.iso.datetime(),state:z.enum(["current","changed","deleted"]),current:FileMetadata.nullable(),summary:FileSummaryView.nullable()}).strict();
export const FileSummaryJob = z.object({workspaceId:ResourceId,path:WorkspacePath,version:ResourceId,leaseId:ResourceId,
  content:z.string().max(65_536),partial:z.boolean()}).strict();
export const FileSummaryClaim = z.object({job:FileSummaryJob.nullable()}).strict();
export const FileSummaryFinish = z.object({workspaceId:ResourceId,path:WorkspacePath,version:ResourceId,leaseId:ResourceId,
  state:z.enum(["ready","failed"]),text:z.string().trim().min(1).max(600).optional(),model:IdentityId,
  usage:z.array(ModelCallReport).max(32)}).strict().refine(v=>v.state!=="ready" || Boolean(v.text));
export const SessionFilePage = z.object({sessionId:ResourceId,workspaceId:ResourceId.nullable(),
  items:z.array(SessionFile).max(100),nextCursor:WorkspacePath.nullable()}).strict();
export const FileChangeQuery = z.object({ runId:ResourceId.optional(), after:ResourceId.optional(),
  limit:z.coerce.number().int().min(1).max(100).default(20) }).strict();
export const FileChange = z.object({ id:ResourceId,workspaceId:ResourceId,path:WorkspacePath,
  source:z.enum(["agent","user"]),runId:ResourceId.nullable(),attempt:z.number().int().positive().nullable(),
  kind:z.enum(["added","modified","deleted","unchanged"]),createdAt:z.iso.datetime(),
  beforeVersion:ResourceId.nullable(),afterVersion:ResourceId.nullable(),
  beforeBytes:z.number().int().nonnegative(),afterBytes:z.number().int().nonnegative(),
  beforeMediaType:z.string().nullable(),afterMediaType:z.string().nullable(),
  diffStatus:z.enum(["text","binary","expired","unchanged"]),
}).strict();
export type FileChange = z.infer<typeof FileChange>;
export const FileChangePage = z.object({items:z.array(FileChange).max(100),nextCursor:ResourceId.nullable()}).strict();
export const DiffLine = z.object({kind:z.enum(["context","added","removed","gap"]),
  oldLine:z.number().int().positive().nullable(),newLine:z.number().int().positive().nullable(),
  text:z.string(),noNewline:z.boolean()}).strict();
export const FileDiff = z.object({change:FileChange,lines:z.array(DiffLine).max(2000),
  addedLines:z.number().int().nonnegative(),removedLines:z.number().int().nonnegative(),
  algorithm:z.enum(["lcs","coarse","none"]),truncated:z.boolean()}).strict();
export type FileDiff = z.infer<typeof FileDiff>;
export const PPTX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation" as const;
export const ARTIFACT_MAX_BYTES = 8 * 1024 * 1024;
// Transport budget for image writes. PPTX downloads use the saved file length.
export const ARTIFACT_JSON_MAX_BYTES = 12 * 1024 * 1024;
const artifactBase64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/).refine(v=>v.length%4===0);
export const GeneratedImageBase64 = artifactBase64.min(8).max(Math.ceil(ARTIFACT_MAX_BYTES / 3) * 4);
export const ArtifactDownloadQuery = FileQuery.extend({ version: ResourceId }).strict();
export const BinaryFile = FileMetadata.extend({ mediaType: z.literal(PPTX_MEDIA_TYPE),
  dataBase64: artifactBase64.min(8) }).strict();
// General downloads are distinct from the renderer's strictly PPTX-only protocol.
export const DownloadFile = FileMetadata.extend({mediaType:z.enum(["text/plain; charset=utf-8",PPTX_MEDIA_TYPE,"image/png",HTML_COURSEWARE_MEDIA_TYPE]),
  dataBase64:artifactBase64}).strict().refine(file=>file.mediaType!=="image/png" || (file.sizeBytes<=ARTIFACT_MAX_BYTES && file.dataBase64.length<=Math.ceil(ARTIFACT_MAX_BYTES/3)*4));
export const ImageGenerate = z.object({
  references:z.array(z.object({path:WorkspacePath,version:z.uuid()}).strict()).max(8).optional().describe("Actual reference images from the authorized workspace, in order."),
  prompt: z.string().trim().min(1).max(16000),
  slideVisual: z.object({
    deckPath: WorkspacePath.refine(path => path.endsWith(".pptx")).describe("Output path of the presentation these visuals belong to."),
    style: z.string().trim().min(1).max(2000).optional().describe("Shared art direction: topic, visual medium, palette, background and recurring motifs. Set on the first image of a deck in this run; omit to reuse."),
    composition: z.string().trim().min(1).max(2000).describe("This slide's message, subject placement, viewpoint and negative space for the intended image slot."),
  }).strict().optional(),
  purpose: z.enum(["illustration", "icon", "slide-design", "slide-background"]).optional().describe("Use slide-background for an edge-to-edge text-free slide backdrop with reserved typography regions and actual style/layout references. Use slide-design for a complete slide with text. Use icon for a compact symbol."),
  aspectRatio: z.enum(["square", "landscape", "portrait", "16:9", "4:3"]).optional().describe("Generation canvas. Defaults to square for icons and landscape for illustrations."),
  outputPath: WorkspacePath.refine(path => path.endsWith(".png")),
  expectedVersion: ResourceId.nullable(),
}).strict();
export type ImageGenerate = z.infer<typeof ImageGenerate>;
export const ImageReferences=ImageGenerate.shape.references.unwrap();
export const ImageReferencePixels=z.object({images:z.array(z.string()).max(8)}).strict();
export function imageCanvas(input: ImageGenerate) {
  return input.aspectRatio ?? (["slide-design", "slide-background"].includes(input.purpose ?? "") ? "16:9" : input.purpose === "icon" ? "square" : "landscape");
}
export const ImageOperation = z.discriminatedUnion("action", [
  z.object({action: z.literal("prepare"), input: ImageGenerate}).strict(),
  z.object({action: z.literal("save"), input: ImageGenerate, dataBase64: GeneratedImageBase64}).strict(),
]);
export const ImageInspect = ArtifactDownloadQuery.extend({mode:z.enum(["artwork","page-layout"]).optional(),purpose:z.string().trim().min(1).max(1500)}).strict();
export const ImagePreview = z.object({width:z.number().int().positive(),height:z.number().int().positive(),
  jpeg:z.string().min(4).max(2*1024*1024)}).strict();
export const ImageLayoutReview = z.object({path:WorkspacePath,version:ResourceId,width:z.number().int().positive(),
  height:z.number().int().positive(), observations:z.string().trim().min(1).max(6000)}).strict();
export const ImagePrepared = z.object({ file: FileMetadata.nullable() }).strict();
export const PresentationExport = z.object({
  slides: z.array(z.object({ path: WorkspacePath, version: ResourceId }).strict()).min(1).max(20),
  aspectRatio: z.enum(["16:9", "4:3"]).default("16:9"),
  outputPath: WorkspacePath.refine(value => value.endsWith(".pptx")), expectedVersion: ResourceId.nullable(),
  // No review credentials or fake approval records are accepted from the model.
  acceptUnreviewedDraft: z.literal(true),
}).strict();
export type PresentationExport = z.infer<typeof PresentationExport>;
export { PresentationDeck, type SourceCrop } from "./ppt.js";
import { PresentationDeck } from "./ppt.js";
export const PresentationCreate=PresentationDeck.safeExtend({outputPath:WorkspacePath.refine(v=>v.endsWith(".pptx")),expectedVersion:ResourceId.nullable()}).strict();
export type PresentationCreate=z.infer<typeof PresentationCreate>;
export const PresentationExportResult = z.object({ file: FileMetadata, quality: z.literal("unreviewed-draft"),
  warning: z.literal("PRESENTATION_NOT_VISUALLY_REVIEWED") }).strict();
export const PresentationOperation = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), input: PresentationExport }).strict(),
  z.object({ action: z.literal("poll"), jobId: ResourceId }).strict(),
]);
export const PresentationProgress = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["queued", "running"]), jobId: ResourceId }).strict(),
  z.object({ state: z.literal("succeeded"), jobId: ResourceId, result: PresentationExportResult }).strict(),
]);
// Private workspace → renderer protocol. Scope is assigned by online authorization, never by the model.
export const PresentationScope = z.object({ workspaceId: ResourceId, runId: ResourceId,
  attempt: z.number().int().positive(), leaseId: ResourceId }).strict();
export const PresentationJobInput = z.object({ scope: PresentationScope, input: PresentationExport,
  html: z.array(z.string().min(1).max(65_536).refine(v => new TextEncoder().encode(v).length <= 65_536)).min(1).max(20),
}).strict().refine(v => v.html.length === v.input.slides.length, "Slide count mismatch");
export type PresentationJobInput = z.infer<typeof PresentationJobInput>;
export const PresentationJobPoll = z.object({ scope: PresentationScope, jobId: ResourceId }).strict();
export const PresentationJobStatus = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["queued", "running"]), jobId: ResourceId }).strict(),
  z.object({ state: z.literal("failed"), jobId: ResourceId, code: z.literal("PRESENTATION_FAILED") }).strict(),
  z.object({ state: z.literal("ready"), jobId: ResourceId, input: PresentationExport,
    dataBase64: BinaryFile.shape.dataBase64 }).strict(),
]);
export const WorkspaceTool = z.enum(["workspace.list", "workspace.read", "workspace.write", "presentation.export", "presentation.create", "image.generate", "image.inspect", "ppt.workflow", "courseware.build"]);
export const WorkflowStep = z.object({ access:StepAccess.optional(), id: IdentityId, instructions: z.string().min(1).max(4000),
  maxTurns: z.number().int().min(1).max(50), tools: z.array(AgentTool).max(AgentTool.options.length),
  whenPreviousEquals: z.object({key:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),value:z.string().min(1).max(200)}).strict().optional(),
  whenPreviousContains: z.string().min(1).max(200).optional() }).strict();
export const WorkflowDefinition = z.object({ steps: z.array(WorkflowStep).min(1).max(8) }).strict();
const SkillName = z.string().min(1).max(128).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const SkillReference = z.object({ id: IdentityId, version: z.number().int().positive() }).strict();
export const SkillLibraryPolicy = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("auto") }).strict(), z.object({ mode: z.literal("off") }).strict(),
  z.object({ mode: z.literal("selected"), skills: z.array(SkillReference).max(20) }).strict(),
]);
export const SkillUpload = z.object({
  slug: SkillName, expectedVersion: z.number().int().min(0), visibility: z.enum(["private", "tenant"]),
  archiveBase64: z.string().min(4).max(349528).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
}).strict();
export const SkillUpdate = z.object({ active: z.boolean(), expectedRevision: z.number().int().positive() }).strict();
export const SkillRevision = z.object({ expectedRevision: z.number().int().positive() }).strict();
export const SkillSummary = z.object({
  id: IdentityId, version: z.number().int().positive(), slug: SkillName, name: SkillName, description: z.string().min(1).max(1000),
  visibility: z.enum(["private", "tenant"]), active: z.boolean(), deleted: z.boolean().default(false), revision: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/), fileCount: z.number().int().min(1).max(21),
  createdAt: z.iso.datetime(), canManage: z.boolean(),
}).strict();
export const SkillPage = z.object({ items: z.array(SkillSummary).max(200), enabled: z.boolean() }).strict();
export const SkillResourcePath = z.string().min(1).max(240).regex(/^(?:references|assets)\/[a-zA-Z0-9_/-]+\.(?:md|txt|json|csv)$/)
  .refine(path => path.split("/").every(part => part && part !== "." && part !== ".."));
export const SkillResource = z.object({ path: SkillResourcePath, content: z.string().max(32768) }).strict();
export const SkillPackage = z.object({ name: SkillName, description: z.string().min(1).max(1000),
  instructions: z.string().min(1).max(8000), resources: z.array(SkillResource).max(20),
  invocation: z.object({ modelInvocable: z.boolean(), userInvocable: z.boolean() }).strict(),
}).strict();
export const LibrarySkill = SkillPackage.extend({ id: IdentityId, version: z.number().int().positive(), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const SkillSnapshot = z.object({ items: z.array(LibrarySkill).max(20) }).strict();
export const SkillDetail = z.object({ skill: SkillSummary, package: SkillPackage }).strict();
export const ApprovedSkill = z.object({
  id: IdentityId, version: z.number().int().positive(),
  name: SkillName.optional(), description: z.string().min(1).max(1000).optional(),
  instructions: z.string().min(1).max(8000),
  invocation: z.object({ modelInvocable: z.boolean(), userInvocable: z.boolean() }).strict().optional(),
}).strict().refine(skill => SkillName.safeParse(skill.name ?? skill.id).success,
  "Skill requires a native kebab-case name (or id)");
const CompatibleFrom = z.array(DefinitionReference.shape.version).min(1).max(100)
  .refine(versions => new Set(versions).size === versions.length);
export const AgentDefinition = z.object({
  compatibleFrom: CompatibleFrom.optional(), application: ApplicationPolicy.optional(), objectPolicy:ObjectPolicy.optional(),
  presentationMode: z.literal("page-reference").optional(),
  id: IdentityId, version: z.number().int().positive(), name: z.string().min(1).max(100),
  description: z.string().max(1000), systemPrompt: z.string().min(1).max(16_000),
  model: z.object({ provider: z.literal("deepseek-official"), name: IdentityId }).strict(),
  tools: z.array(AgentTool).max(AgentTool.options.length),
  knowledgeSources: z.array(IdentityId).min(1).max(16).optional(),
  skills: z.array(ApprovedSkill).max(10),
  skillLibrary: SkillLibraryPolicy.optional(), memory: MemoryPolicy.optional(),
  execution: z.object({
    maxTurns: z.number().int().min(1).max(50), maxOutputTokens: z.number().int().min(1).max(MODEL_MAX_OUTPUT_TOKENS),
    timeoutSeconds: z.number().int().min(1).max(3600),
  }).strict(),
  workflow: WorkflowDefinition.optional(),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.skills.map(s => s.id)).size !== value.skills.length ||
    new Set(value.skills.map(s => s.name ?? s.id)).size !== value.skills.length) {
    ctx.addIssue({ code: "custom", message: "Skill IDs and native names must be unique", path: ["skills"] });
  }
  if (value.tools.includes("knowledge.search") && !value.knowledgeSources?.length ||
    value.knowledgeSources && new Set(value.knowledgeSources).size !== value.knowledgeSources.length) {
    ctx.addIssue({ code: "custom", message: "Knowledge tools require unique approved source IDs", path: ["knowledgeSources"] });
  }
  const application=value.application ?? value.objectPolicy;
  if(value.objectPolicy && (value.application || value.tools.includes("teaching.design")) ||
    value.workflow && value.tools.includes("project.objects") && !value.objectPolicy)
    ctx.addIssue({code:"custom",message:"Use one application policy per workflow",path:["objectPolicy"]});
  if(application) {
    const tool=value.objectPolicy?"project.objects":"teaching.design";
    const kinds=new Set(application.objects.map(o=>o.id));
    const skills=new Set([...value.skills,...(value.skillLibrary?.mode==="selected"?value.skillLibrary.skills:[])].map(s=>s.id));
    for(const object of value.application?.objects??[]){
      const id=object.skillId;
      if(!id)continue;
      const writers=value.workflow?.steps.filter(step=>step.access?.writes.includes(object.id))??[];
      if(!skills.has(id) || !writers.length || writers.some(w=>w.access?.skillIds && !w.access.skillIds.includes(id)))
        ctx.addIssue({code:"custom",message:"Output skill must be selected and permitted for each writer",path:["application","objects"]});
    }
    if(!value.tools.includes(tool) || !value.workflow || value.workflow.steps.some(step=>
      !step.access || step.access.writes.some(k=>!kinds.has(k)) ||
      value.objectPolicy && step.tools.includes("knowledge.search") && !step.access.knowledge ||
      step.access.writes.length && (!step.tools.includes(tool) || !step.access.content) ||
      step.access.skillIds?.some(id=>!skills.has(id))))
      ctx.addIssue({code:"custom",message:"Invalid application role, tool or output",path:["workflow"]});
  } else if(value.workflow?.steps.some(step=>step.access)) {
    ctx.addIssue({code:"custom",message:"Role policies require an application",path:["workflow"]});
  }
  if (!value.workflow) return;
  const steps = value.workflow.steps;
  if (value.tools.includes("teaching.design") && steps.some(step=>
    step.tools.includes("knowledge.search") && (!canSearchTeaching(step) || !step.tools.includes("teaching.design")))) {
    ctx.addIssue({code:"custom",message:"Scoped retrieval requires explicit access",path:["workflow"]});
  }
  if (new Set(steps.map(s => s.id)).size !== steps.length || steps[0]?.whenPreviousContains !== undefined || steps[0]?.whenPreviousEquals ||
    steps.some(s=>s.whenPreviousContains && s.whenPreviousEquals) ||
    steps.reduce((sum, s) => sum + s.maxTurns, 0) > value.execution.maxTurns ||
    steps.some(s => new Set(s.tools).size !== s.tools.length || s.tools.some(tool => !value.tools.includes(tool)) ||
      value.systemPrompt.length + s.instructions.length + 64 > 16_000)) {
    ctx.addIssue({ code: "custom", message: "Invalid workflow identity, budget, tools or prompt size", path: ["workflow"] });
  }
});
export type AgentDefinition = z.infer<typeof AgentDefinition>;
export const DefinitionSummary = z.object({ id: AgentDefinition.shape.id, version: AgentDefinition.shape.version,
  name: AgentDefinition.shape.name, description: AgentDefinition.shape.description, tools: AgentDefinition.shape.tools,
  application: z.literal(true).optional(), isDefault: z.boolean(), kind: z.enum(["agent", "workflow"]).default("agent") });
export const DefinitionPage = z.object({ items: z.array(DefinitionSummary) }).strict();
// Studio only accepts text/configuration. Provider, sources and execution budget are inherited from an authorized platform template.
export const StudioPublish = z.object({
  compatibleFrom: CompatibleFrom.optional(), application: ApplicationPolicy.optional(), objectPolicy:ObjectPolicy.optional(),
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(48),
  expectedVersion: z.number().int().min(0), base: DefinitionReference,
  name: z.string().trim().min(1).max(100), description: z.string().max(1000),
  systemPrompt: z.string().min(1).max(16_000), tools: z.array(AgentTool).max(AgentTool.options.length),
  skills: z.array(ApprovedSkill).max(10), skillLibrary: SkillLibraryPolicy.optional(), memory: MemoryPolicy.optional(), workflow: WorkflowDefinition.optional(),
}).strict();
export type StudioPublish = z.infer<typeof StudioPublish>;
export const StudioAgent = z.object({ id: IdentityId, slug: z.string(), version: z.number().int().positive(),
  base: DefinitionReference, updatedBy: IdentityId, updatedAt: z.iso.datetime() }).strict();
export const StudioState = z.object({ enabled: z.boolean(), canPublish: z.boolean(), items: z.array(StudioAgent) }).strict();
export const SessionBinding = z.object({
  workspaceId: ResourceId, agentDefinitionId: IdentityId, agentDefinitionVersion: z.number().int().positive(),
}).strict();
export type SessionBinding = z.infer<typeof SessionBinding>;

export const RunState = z.enum(["queued", "running", "succeeded", "failed", "canceled"]);
export const RunFailure = z.enum(["EXECUTION_FAILED", "MODEL_OUTPUT_LIMIT", "TIMEOUT", "LEASE_EXPIRED", "QUOTA_EXCEEDED"]);
export const Run = z.object({
  id: ResourceId, sessionId: ResourceId, messageId: ResourceId, state: RunState,
  attempt: z.number().int().nonnegative(), output: z.string().max(MODEL_OUTPUT_MAX_CHARS).nullable(),
  failureCode: RunFailure.nullable(), createdAt: z.string(), updatedAt: z.string(),
}).strict();
export type Run = z.infer<typeof Run>;
export const RunPage = z.object({ items: z.array(Run), nextCursor: ResourceId.nullable() }).strict();
export const RunListQuery = PageQuery.extend({ sessionId: ResourceId.optional() });
export const ExecutionPool = z.enum(["mixed", "standard", "heavy"]);
export type ExecutionPool = z.infer<typeof ExecutionPool>;
export const ClaimOptions = z.object({ pool: ExecutionPool.optional() }).strict();
export const RunRequest = z.object({
  eventId: ResourceId, eventType: z.literal("conversation.message.accepted.v1"),
  producer: z.literal("dsh-agent-chat"), tenantId: IdentityId, ownerUid: IdentityId,
  sessionId: ResourceId, subjectId: ResourceId, occurredAt: z.string(), traceId: z.string().max(128),
  traceparent: z.string().regex(/^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-0[01]$/).optional(),
  payload: z.object({ messageId: ResourceId, definitionId: IdentityId.optional() }).strict(),
}).strict();
export type RunRequest = z.infer<typeof RunRequest>;
export const RunLease = z.object({ leaseId: ResourceId, attempt: z.number().int().positive() }).strict();
export const ObjectRequest=RunLease.extend({operation:ObjectOperation}).strict();
export const TeachingRequest = RunLease.extend({operation:TeachingOperation}).strict();
export const MemoryRequest = RunLease.extend({operation:MemoryOperation}).strict();
export type RunLease = z.infer<typeof RunLease>;
export const WorkerPreview = z.object({ lease: RunLease, ...previewFields }).strict();
export type WorkerPreview = z.infer<typeof WorkerPreview>;
export const RunInputRequest=RunLease.extend({historyMode:z.enum(["full","native"]).optional()}).strict();
export const SessionRenewal=z.object({sessionIds:z.array(ResourceId).max(128).refine(ids=>new Set(ids).size===ids.length)}).strict();
export const SessionOwnership=z.object({sessionIds:z.array(ResourceId).max(128),ttlMs:z.number().int().min(10000).max(600000)}).strict();
export const WorkerUsageReport = z.object({ lease: RunLease, report: ModelCallReport }).strict();
export type WorkflowStep = z.infer<typeof WorkflowStep>;
export const SkillCallReport = z.discriminatedUnion("phase", [
  z.object({ kind:z.literal("skill"),phase:z.literal("started"),invocationId:ResourceId,
    name:z.string().max(128).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).nullable(),
    operation:z.enum(["load","resource"]),trigger:z.enum(["model","user"]),resourcePath:SkillResourcePath.nullable() }).strict(),
  z.object({kind:z.literal("skill"),phase:z.literal("finished"),invocationId:ResourceId,
    status:z.enum(["succeeded","failed"]),durationMs:z.number().int().min(0).max(3_600_000),
    errorCode:z.enum(["SKILL_UNAVAILABLE","SKILL_NOT_INVOCABLE","OPERATION_FAILED","CANCELED"]).nullable()}).strict()
    .refine(v=>(v.status==="succeeded")===(v.errorCode===null))
]);
export type SkillCallReport = z.infer<typeof SkillCallReport>;
export const SkillCall = z.object({ id:ResourceId,runId:ResourceId,messageId:ResourceId,sessionId:ResourceId,
  attempt:z.number().int().positive(),stepId:z.string().nullable(),name:z.string().nullable(),skillId:z.string().nullable(),
  version:z.number().int().positive().nullable(),source:z.enum(["inline","library"]).nullable(),
  operation:z.enum(["load","resource"]),trigger:z.enum(["model","user"]),resourcePath:SkillResourcePath.nullable(),
  status:z.enum(["running","succeeded","failed","interrupted"]),startedAt:z.iso.datetime(),completedAt:z.iso.datetime().nullable(),
  durationMs:z.number().int().nonnegative().nullable(),errorCode:z.string().nullable() }).strict();
export const SkillCallPage = z.object({items:z.array(SkillCall).max(100),nextCursor:ResourceId.nullable()}).strict();
export const RunProgress = z.discriminatedUnion("kind", [
  SkillCallReport,
  z.object({ kind: z.literal("files") }).strict(),
  z.object({ kind: z.literal("warning"), code: KnowledgeWarning }).strict(),
  z.object({ kind: z.literal("workflow"), stepId: IdentityId, state: z.enum(["running", "skipped", "succeeded"]),
    output: z.string().min(1).max(MODEL_OUTPUT_MAX_CHARS).refine(value => value.isWellFormed() && !value.includes("\0")).optional() }).strict()
    .refine(value => (value.state === "succeeded") === (value.output !== undefined), "Only completed steps supply output"),
  z.object({ kind: z.literal("text"), call: z.number().int().min(1).max(50), text: z.string().min(1).max(4096)
    .refine(value => value.isWellFormed() && !value.includes("\0"), "Invalid preview text") }).strict(),
  z.object({ kind: z.literal("tool"), tool: RuntimeTool }).strict(),
  z.object({ kind: z.literal("retry"), call: z.number().int().min(1).max(50),
    retry: z.number().int().min(1).max(5), maxRetries: z.number().int().min(1).max(5),
    delayMs: z.number().int().min(0).max(10_000) }).strict()
    .refine(value => value.retry <= value.maxRetries, "Retry exceeds limit"),
]);
export type RunProgress = z.infer<typeof RunProgress>;
export const WorkerProgress = z.object({ lease: RunLease, sequence: z.number().int().min(1).max(4096), report: RunProgress }).strict();
export const UsageRecorded = z.object({ recorded: z.literal(true) }).strict();
export const ClaimedRun = z.object({
  run: Run, actor: Principal, lease: RunLease, leaseExpiresAt: z.string(), deadlineAt: z.string(),
  traceparent: z.string().regex(/^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-0[01]$/).optional(),
}).strict();
export type ClaimedRun = z.infer<typeof ClaimedRun>;
export const ClaimResult = z.object({ claim: ClaimedRun.nullable() }).strict();
export const FinishRun = z.discriminatedUnion("state", [
  RunLease.extend({ state: z.literal("succeeded"), output: z.string().min(1).max(MODEL_OUTPUT_MAX_CHARS) }).strict(),
  RunLease.extend({ state: z.literal("failed"), failureCode: z.enum(["EXECUTION_FAILED", "MODEL_OUTPUT_LIMIT", "TIMEOUT", "QUOTA_EXCEEDED"]) }).strict(),
]);
export type FinishRun = z.infer<typeof FinishRun>;

// 执行输入仅通过持有有效租约的工作进程接口下发，不属于前端查询协议。
// 传输/内存保护，不是模型窗口；超限失败而不是丢弃历史。
export const EXECUTION_HISTORY_MAX_BYTES = 32 * 1024 * 1024;
export const EXECUTION_INPUT_MAX_BYTES = 64 * 1024 * 1024;
export const ExecutionContext = z.object({
  taskId:ResourceId.optional(),
  historyMode:z.enum(["full","native"]).optional(),
  attachmentMessages:z.array(z.object({id:ResourceId,attachments:z.array(UploadedAttachment).max(4)}).strict()).optional(),
  attachmentScope:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  sessionId: ResourceId, messageId: ResourceId, binding: SessionBinding,
  messages: z.array(Message.extend({ content: z.string().min(1).max(MODEL_OUTPUT_MAX_CHARS) })).min(1)
    .refine(messages => new TextEncoder().encode(JSON.stringify(messages)).byteLength <= EXECUTION_HISTORY_MAX_BYTES, "Execution history transport limit exceeded"),
  // 兼容已保存的旧快照；新 Chat 始终返回 false，运行器拒绝执行旧裁剪快照。
  truncated: z.boolean(),
}).strict();
export type ExecutionContext = z.infer<typeof ExecutionContext>;
export const ExecutionInput = z.object({
  continuation:z.object({id:z.uuid(),stepId:IdentityId,decision:z.enum(["approve","return"]),reason:z.string().max(500).optional()}).strict().optional(),
  runId: ResourceId, context: ExecutionContext, definition: AgentDefinition, capturedAt: z.iso.datetime(),
  recalledMemories: z.array(MemoryEntry).max(12).optional(),
  skillLibrary: z.array(LibrarySkill).max(20).optional(),
}).strict();
export type ExecutionInput = z.infer<typeof ExecutionInput>;
export const NO_MATCHING_CONTINUATION = "工作流已完成，后续步骤均未满足执行条件。";
export const WorkflowProgress = z.object({ runId: ResourceId, state: RunState, enabled: z.boolean(),
  steps: z.array(z.object({ id: IdentityId, state: z.enum(["pending", "running", "succeeded", "skipped", "interrupted"]),
    startedAt: z.iso.datetime().nullable(), completedAt: z.iso.datetime().nullable() }).strict()).max(8) }).strict();
export const AssistantResult = z.object({
  runId: ResourceId, messageId: ResourceId, output: z.string().min(1).max(MODEL_OUTPUT_MAX_CHARS),
}).strict();
export type AssistantResult = z.infer<typeof AssistantResult>;
export const AssistantMessage = Message.extend({
  role: z.literal("assistant"), runId: ResourceId, replyToMessageId: ResourceId,
});

// 令牌携带租约引用，不接受模型指定用户、租户或工作区。
export const WorkspaceRunReference = RunLease.extend({ runId: ResourceId, workerId: IdentityId }).strict();
export type WorkspaceRunReference = z.infer<typeof WorkspaceRunReference>;
export const WorkspaceCapability = z.object({ token: z.string(), expiresAt: z.number().int().positive() }).strict();
export type WorkspaceCapability = z.infer<typeof WorkspaceCapability>;
export const WorkspaceAuthorizationRequest = WorkspaceRunReference.extend({ tool: WorkspaceTool }).strict();
export type WorkspaceAuthorizationRequest = z.infer<typeof WorkspaceAuthorizationRequest>;
export const WorkspaceAuthorization = WorkspaceAuthorizationRequest.extend({
  confirmedFingerprints:z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(16).optional(),
  workflowAttachments:z.array(UploadedAttachment).max(4).optional(),
  actor: Principal, workspaceId: ResourceId, sessionId: ResourceId, leaseExpiresAt: z.iso.datetime(),
}).strict();
export type WorkspaceAuthorization = z.infer<typeof WorkspaceAuthorization>;
export const WorkspaceToolCall = z.discriminatedUnion("tool", [
  z.object({tool:z.literal("ppt.workflow"),arguments:PptWorkflow}).strict(),
  z.object({tool:z.literal("courseware.build"),arguments:CoursewareBuild}).strict(),
  z.object({tool:z.literal("image.inspect"),arguments:ImageInspect}).strict(),
  z.object({ tool: z.literal("presentation.create"), arguments: PresentationCreate }).strict(),
  z.object({ tool: z.literal("workspace.list"), arguments: FileListQuery }).strict(),
  z.object({ tool: z.literal("workspace.read"), arguments: FileQuery }).strict(),
  z.object({ tool: z.literal("workspace.write"), arguments: WriteTextFile }).strict(),
]);
export type WorkspaceToolCall = z.infer<typeof WorkspaceToolCall>;
export const WorkspaceToolResult = z.discriminatedUnion("tool", [
  z.object({tool:z.literal("ppt.workflow"),result:PptWorkflowResult}).strict(),
  z.object({tool:z.literal("courseware.build"),result:CoursewareBuildResult}).strict(),
  z.object({ tool: z.literal("presentation.create"), result: PresentationExportResult }).strict(),
  z.object({ tool: z.literal("workspace.list"), result: FilePage }).strict(),
  z.object({ tool: z.literal("workspace.read"), result: TextFile }).strict(),
  z.object({ tool: z.literal("workspace.write"), result: FileMetadata }).strict(),
]);
export type WorkspaceToolResult = z.infer<typeof WorkspaceToolResult>;
export const WorkspaceExecutionResult = z.union([WorkspaceToolResult, ImagePreview]);

// Read-only graph/vector retrieval. No model-supplied URL, credential, actor or database query.
export const KnowledgeSearch = z.object({ sourceId: IdentityId,
  query: z.string().trim().min(3).max(2000).refine(v => v.isWellFormed() && !v.includes("\0")),
  keywords: z.array(z.string().trim().min(1).max(80)).min(1).max(8),
  mode: z.enum(["mix", "hybrid", "local", "global"]).default("mix"),
  limit: z.number().int().min(1).max(10).default(5),
  filters: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
    z.union([z.string().max(256).refine(value => value.isWellFormed() && !value.includes("\0")), z.number().finite(), z.boolean(), z.null()]))
    .refine(value => Object.keys(value).length <= 8, "At most eight approved exact filters").optional(),
}).strict();
export type KnowledgeSearch = z.infer<typeof KnowledgeSearch>;
export const KnowledgeToolCall = z.object({ tool: z.literal("knowledge.search"), arguments: KnowledgeSearch }).strict();
export const KnowledgeResult = z.object({ sourceId: IdentityId, truncated: z.boolean(),
  chunks: z.array(z.object({ citation: z.string().max(200), content: z.string().max(4000) }).strict()).max(10),
  entities: z.array(z.object({ name: z.string().max(200), type: z.string().max(100), description: z.string().max(1000) }).strict()).max(10),
  relationships: z.array(z.object({ source: z.string().max(200), target: z.string().max(200), description: z.string().max(1000) }).strict()).max(10),
}).strict();
// A rejected read is explicit, never disguised as a successful empty retrieval.
export const KnowledgeToolError = z.object({ error: z.object({ code: z.enum([
  "KNOWLEDGE_FORBIDDEN", "KNOWLEDGE_UNAVAILABLE", "KNOWLEDGE_INVALID_REQUEST",
]) }).strict() }).strict();
export const KnowledgeToolResult = z.object({ tool: z.literal("knowledge.search"), result: z.union([KnowledgeResult, KnowledgeToolError]) }).strict();
export const KnowledgeSources = z.object({ sourceIds: z.array(IdentityId).max(16)
  .refine(ids => new Set(ids).size === ids.length) }).strict();
// Discovery returns metadata only; it does not grant permission to execute a workflow step.
export const KnowledgeSourceAuthorization = WorkspaceRunReference.extend({
  sourceIds: KnowledgeSources.shape.sourceIds, actor: Principal, workspaceId: ResourceId, leaseExpiresAt: z.iso.datetime(),
}).strict();
export type KnowledgeSourceAuthorization = z.infer<typeof KnowledgeSourceAuthorization>;
export const KnowledgeAuthorizationRequest = WorkspaceRunReference.extend({ tool: z.literal("knowledge.search"), sourceId: IdentityId }).strict();
export const KnowledgeAuthorization = KnowledgeAuthorizationRequest.extend({
  actor: Principal, workspaceId: ResourceId, leaseExpiresAt: z.iso.datetime(),
  requiredFilters:KnowledgeSearch.shape.filters
}).strict();
export type KnowledgeAuthorization = z.infer<typeof KnowledgeAuthorization>;
export const AgentToolCall = z.discriminatedUnion("tool", [...WorkspaceToolCall.options, KnowledgeToolCall,
  z.object({tool:z.literal("project.objects"),arguments:ObjectOperation}).strict(),
  z.object({tool:z.literal("teaching.design"),arguments:TeachingOperation}).strict(),
  z.object({tool:z.literal("memory"),arguments:MemoryOperation}).strict(),
    z.object({tool:z.literal("image.generate"),arguments:ImageGenerate}).strict(),
  z.object({tool:z.literal("presentation.export"),arguments:PresentationExport}).strict()]);
export const AgentToolResult = z.discriminatedUnion("tool", [...WorkspaceToolResult.options, KnowledgeToolResult,
  z.object({tool:z.literal("project.objects"),result:ObjectResult}).strict(),
  z.object({tool:z.literal("teaching.design"),result:TeachingResult}).strict(),
  z.object({tool:z.literal("memory"),result:MemoryResult}).strict(),
    z.object({tool:z.literal("image.inspect"),result:z.union([ImageLayoutReview,z.object({error:z.enum(["VISION_NOT_CONFIGURED","VISION_UNAVAILABLE"])}).strict()])}).strict(),
    z.object({tool:z.literal("image.generate"),result:z.union([FileMetadata, z.object({error: z.literal("IMAGE_PROVIDER_NOT_CONFIGURED")}).strict()])}).strict(),
  z.object({tool:z.literal("presentation.export"),result:PresentationExportResult}).strict()]);
export type AgentToolCall = z.infer<typeof AgentToolCall>;
export type AgentToolResult = z.infer<typeof AgentToolResult>;
export { brokerOptions } from "./broker.js";
