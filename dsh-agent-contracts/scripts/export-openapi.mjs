import { writeFile } from "node:fs/promises";
import { z } from "zod";
import * as c from "../dist/index.js";
const names = ["TeachingStorage","TeachingShelf","TeachingAsset","ObjectView","ObjectVersion","ObjectCommand","TeachingVersion", "TeachingView", "TeachingCommand", "MemoryManage", "MemoryPage", "MemoryPolicy", "Principal", "CreateProject", "UpdateProject", "Project", "ProjectPage", "CreateSession", "StartConversation", "StartedConversation", "Session", "SessionPage", "SessionUpgrade", "SendMessage", "Message",
  "NativeImageRef", "NativeFileRef", "UploadedAttachment", "ImageUpload", "AttachmentUpload", "AttachmentPage", "AttachmentConfig", "MessagePage", "Subscription", "ErrorEnvelope", "PublicEvent", "Workspace", "FileMetadata", "SessionFilePage", "FileChangePage", "FileDiff", "SkillCallPage", "PointsBalance", "PointsLedgerPage",
  "TextFile", "WriteTextFile", "FilePage", "DeleteFileResult", "AgentDefinition", "DefinitionPage", "StudioPublish", "StudioState", "Run", "RunPage", "UpdateSession", "QuotaUsage", "AuditPage", "ModelUsageSummary", "WorkflowProgress", "SkillUpload", "SkillUpdate", "SkillRevision", "SkillSummary", "SkillDetail", "SkillPage"];
const schemas = Object.fromEntries(names.map(name => {
  const schema = z.toJSONSchema(c[name], { target: "draft-2020-12" });
  delete schema.$schema;
  return [name, schema];
}));
const ref = name => ({ $ref: "#/components/schemas/" + name });
const json = name => ({ content: { "application/json": { schema: ref(name) } } });
const response = name => ({ description: "成功（Success）", ...json(name) });
const errors = Object.fromEntries([400, 401, 403, 404, 409, 410, 413, 429, 503, 507].map(status =>
  [status, { description: "请求错误（Request error）", ...json("ErrorEnvelope"),
    ...([429,503].includes(status)?{headers:{"Retry-After":{description:"建议重试等待秒数；公开聚合接口过载或限流时提供，重试写入须保留原幂等键。",schema:{type:"integer",minimum:1}}}}:{}) }]));
const id = { in: "path", name: "sessionId", required: true, schema: { type: "string", format: "uuid" } };
const key = { in: "header", name: "Idempotency-Key", required: true,
  schema: { type: "string", pattern: "^[A-Za-z0-9_-]{8,128}$" } };
const page = [
  { in: "query", name: "limit", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
  { in: "query", name: "after", schema: { type: "string", format: "uuid" } },
];
const usageDay = [{ in: "query", name: "day", schema: { type: "string", format: "date" }, description: "UTC（协调世界时）调用开始日期，默认当天。" }];
const operation = (name, status = 200, extra = {}) => ({
  ...extra, responses: { [status]: response(name), ...errors },
});
const workspaceId = { in: "path", name: "workspaceId", required: true, schema: { type: "string", format: "uuid" } };
const filePath = { in: "query", name: "path", required: true, schema: { type: "string", maxLength: 512 },
  description: "虚拟相对路径；不得包含点段、反斜线、百分号、盘符或控制字符。" };
const fileVersion = { in: "query", name: "expectedVersion", required: true, schema: { type: "string", format: "uuid" } };
const document = {
  openapi: "3.1.0", info: { title: "DSH Agent 公共接口（Public API）", version: "0.1.0" },
  security: [{ bearerAuth: [] }],
  paths: {
    "/api/v1/attachments/config": {get:operation("AttachmentConfig")},
    "/api/v1/attachments": {post:operation("UploadedAttachment",201,{parameters:[key],requestBody:{required:true,...json("AttachmentUpload")},description:"DSH 原生附件上传：Base64（六十四进制编码）传输。PNG/JPEG/WebP/GIF原图最多4MiB；PDF/DOCX/XLSX/PPTX/TXT/MD/CSV/JSON文档不设单文件大小上限（仍受磁盘可用空间及运行资源约束）。图片规范化，文档保留原字节并在对话中按需解析；上传不创建会话，每条消息最多4个附件。相同幂等键返回相同附件，正文变化返回409。"})},
    "/api/v1/attachments/{attachmentId}/download": {parameters:[{in:"path",name:"attachmentId",required:true,schema:{type:"string",format:"uuid"}}],get:{responses:{200:{description:"仅本人下载附件：图片为DSH规范化字节，文档为原始上传字节",content:{"application/octet-stream":{schema:{type:"string",format:"binary"}}}},...errors}}},
    "/api/v1/sessions/{sessionId}/attachments": {parameters:[id],get:operation("AttachmentPage",200,{parameters:page,description:"仅本人会话已发送的附件，按附件标识分页。未发送的草稿附件不出现。"})},
    "/api/v1/me": { get: operation("Principal") },
    "/api/v1/projects": { get: operation("ProjectPage", 200, { parameters: page }), post: operation("Project", 201, { parameters: [key], requestBody: { required: true, ...json("CreateProject") }, description: "创建本人项目及独立工作区，不创建会话；同主体与幂等键重放，内容冲突返回409。最多100个项目，无成员共享或自动搬迁。" }) },
    "/api/v1/projects/{projectId}": { parameters: [{ in: "path", name: "projectId", required: true, schema: { type: "string", format: "uuid" } }], get: operation("Project"), patch: operation("Project", 200, { requestBody: { required: true, ...json("UpdateProject") }, description: "只改名称或说明，预期修订控制；不改工作区或迁移会话。" }) },
    "/api/v1/projects/{projectId}/objects/history/{revision}": {
      parameters:[{in:"path",name:"projectId",required:true,schema:{type:"string",format:"uuid"}},
        {in:"path",name:"revision",required:true,schema:{type:"integer",minimum:1}}],get:operation("ObjectVersion")
    },
    "/api/v1/projects/{projectId}/objects": {
      parameters: [{ in:"path", name:"projectId", required:true, schema:{type:"string",format:"uuid"} }],
      get: operation("ObjectView"),post:operation("ObjectView",200,{requestBody:{required:true,...json("ObjectCommand")}})
    },
    "/api/v1/projects/{projectId}/teaching/history/{revision}": {
      parameters:[{in:"path",name:"projectId",required:true,schema:{type:"string",format:"uuid"}},
        {in:"path",name:"revision",required:true,schema:{type:"integer",minimum:1}}],get:operation("TeachingVersion")
    },
    "/api/v1/projects/{projectId}/teaching": {
      parameters: [{ in:"path", name:"projectId", required:true, schema:{type:"string",format:"uuid"} }],
      get: operation("TeachingView"),post:operation("TeachingView",200,{requestBody:{required:true,...json("TeachingCommand")}})
    },
    "/api/v1/projects/{projectId}/teaching/storage": {
      parameters:[{in:"path",name:"projectId",required:true,schema:{type:"string",format:"uuid"}}],
      get:operation("TeachingStorage")
    },
    "/api/v1/projects/{projectId}/teaching/materials": {
      parameters:[{in:"path",name:"projectId",required:true,schema:{type:"string",format:"uuid"}},
        ...["subject","query","status","unassigned","kind"].map(name=>({in:"query",name,schema:{type:"string"}})),
        {in:"query",name:"page",schema:{type:"integer",minimum:1}}],
      get:operation("TeachingShelf")
    },
    "/api/v1/projects/{projectId}/teaching/assets/{assetId}/versions/{version}": {
      parameters: [...["projectId","assetId"].map(name=>({in:"path",name,required:true,schema:{type:"string",format:"uuid"}})),
        {in:"path",name:"version",required:true,schema:{type:"integer",minimum:1,maximum:2147483647}}],
      get:operation("TeachingAsset")
    },
    "/api/v1/memories": {
      get: operation("MemoryPage", 200, { parameters: [page[1]], description: "仅当前登录用户的记忆和待确认项，每页最多 50 条。" }),
      post: operation("MemoryPage", 200, { requestBody: { required: true, ...json("MemoryManage") }, description: "管理个人设置或记忆。修改已有条目需传入当前版本。" }),
    },
    "/api/v1/skills": { get: operation("SkillPage"), post: operation("SkillSummary", 200, { requestBody: { required: true, ...json("SkillUpload") }, description: "发布独立技能ZIP（压缩包），最大256KiB；expectedVersion（预期版本）用于竞争和原请求重放，个人技能仅本人可读，共享发布须租户管理员。" }) },
    "/api/v1/skills/{id}": { parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], patch: operation("SkillSummary", 200, { requestBody: { required: true, ...json("SkillUpdate") } }), delete: operation("SkillSummary", 200, { requestBody: { required: true, ...json("SkillRevision") }, description: "所有者将技能移入回收站，阻止新运行加载；保留版本及名称，支持恢复。" }) },
    "/api/v1/skills/{id}/restore": { parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], post: operation("SkillSummary", 200, { requestBody: { required: true, ...json("SkillRevision") }, description: "所有者恢复技能，恢复后为停用状态，需另行启用。" }) },
    "/api/v1/skills/{id}/versions/{version}": { parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }, { in: "path", name: "version", required: true, schema: { type: "integer", minimum: 1 } }], get: operation("SkillDetail") },
    "/api/v1/sessions/start": { post: operation("StartedConversation", 202, { parameters: [key], requestBody: { required: true, ...json("StartConversation") },
      description: "首次发送：同一数据库事务创建会话、保存首条消息、写入审计与运行请求；失败不留下空会话。按当前主体与幂等键去重，重复请求返回同一会话及消息，内容或定义不一致返回409。202表示消息已接受，不代表模型已成功回答。" }) },
    "/api/v1/sessions/{sessionId}/files": {parameters:[id],get:operation("SessionFilePage",200,{parameters:[
      {in:"query",name:"limit",schema:{type:"integer",minimum:1,maximum:100,default:20}},
      {in:"query",name:"after",schema:{type:"string"}}],description:"本人会话的文件树数据：按路径分页，目录由路径构建。同一路径一个节点，标记当前、被其他操作更新或已删除；当前元数据用于预览下载。工作区由会话绑定确定，不接受客户端指定。"})},
    "/api/v1/points": { get: operation("PointsBalance",200,{description:"本人积分余额、冻结、可用及待结算运行数；十进制定点字符串，默认不开启积分计费。"}) },
    "/api/v1/points/ledger": { get: operation("PointsLedgerPage",200,{parameters:page,description:"本人积分入账及扣费流水；已结算项含人民币金额及冻结的计价版本。没有公开发放、分配或扣费接口。"}) },
    "/api/v1/quota": { get: operation("QuotaUsage", 200, { description: "当前用户的并发和保守输出词元预留，不是模型账单。" }) },
    "/api/v1/usage": { get: operation("ModelUsageSummary", 200, { parameters: usageDay, description: "本人模型上报用量，最终一致；待上报与未知用量单独计数。词元总数为十进制字符串，缓存输入与普通输入互斥，推理属于输出子集。不是账单，不退还保守预留。" }) },
    "/api/v1/runs/{runId}/workflow": { parameters: [{ in: "path", name: "runId", required: true, schema: { type: "string", format: "uuid" } }], get: operation("WorkflowProgress",200,{ description: "仅本人步骤进度，不包含中间回答。输入尚未冻结时工作流未加载；运行失败/取消后的活动步骤显示中断，不自动恢复执行。" }) },
    "/api/v1/runs/{runId}/skills": {parameters:[{in:"path",name:"runId",required:true,schema:{type:"string",format:"uuid"}}],get:operation("SkillCallPage",200,{parameters:page,description:"本人运行的实际技能加载和资源读取，倒序游标分页；未确认结束的调用显示中断，正文与原始错误不公开。"})},
    "/api/v1/audit": { get: operation("AuditPage", 200, { parameters: page, description: "仅当前用户的运行、会话及工作区变更审计元数据，无提示词、文件路径、正文或输出文本。" }) },
    "/api/v1/runs": { get: operation("RunPage", 200, { parameters: [...page,
      { in: "query", name: "sessionId", schema: { type: "string", format: "uuid" } }],
      description: "当前用户的运行列表。消息接受到任务入队是异步的，短时间内可能查不到任务。" }) },
    "/api/v1/runs/{runId}": { parameters: [{ in: "path", name: "runId", required: true, schema: { type: "string", format: "uuid" } }],
      get: operation("Run") },
    "/api/v1/runs/{runId}/cancel": { parameters: [{ in: "path", name: "runId", required: true, schema: { type: "string", format: "uuid" } }],
      post: operation("Run", 200, { description: "不带正文。撤销排队/运行任务；运行取消不证明远程进程已停止。终态成功/失败不可取消。" }) },
    "/api/v1/workspaces/ensure": { post: operation("Workspace", 200, {
      description: "为当前身份分配或取得唯一工作区。不接受用户/租户标识；没有请求正文。",
    }) },
    "/api/v1/workspaces/{workspaceId}": { parameters: [workspaceId], get: operation("Workspace") },
    "/api/v1/workspaces/{workspaceId}/changes": { parameters: [workspaceId], get: operation("FileChangePage", 200, { parameters: [...page,
      {in:"query",name:"runId",schema:{type:"string",format:"uuid"}}], description:"本人工作区已提交的文件变更，倒序游标分页，可按运行筛选；不含正文。" }) },
    "/api/v1/workspaces/{workspaceId}/changes/{changeId}": { parameters: [workspaceId,
      {in:"path",name:"changeId",required:true,schema:{type:"string",format:"uuid"}}], get: operation("FileDiff",200,{description:"文本逐行差异，最多2000行；二进制只返回元数据。文本快照保留30天，每工作区合计16MiB，先到者触发回收。"}) },
    "/api/v1/workspaces/{workspaceId}/files": {
      parameters: [workspaceId], get: operation("FilePage", 200, { parameters: [
        { in: "query", name: "limit", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
        { in: "query", name: "prefix", schema: { type: "string" }, description: "目录前缀，不带末尾斜线；省略表示全部文件。" },
        { in: "query", name: "after", schema: { type: "string" }, description: "上页返回的文件路径游标。" },
      ] }),
    },
    "/api/v1/workspaces/{workspaceId}/download": { get: {parameters:[workspaceId,filePath,{in:"query",name:"version",required:true,schema:{type:"string",format:"uuid"}}],
      description:"下载本人工作区指定当前版本的原始文件字节，包括文本文件、离线交互 HTML 课件与 PPTX 草稿；Cookie（会话凭证）由 Web 代理转换身份。过期版本返回404，不生成公共对象链接，不自动切换版本。",
      responses:{200:{description:"强制附件下载；PPTX 未通过视觉审核",headers:{"Content-Disposition":{schema:{type:"string"}}},content:{"image/png":{schema:{type:"string",format:"binary"}},"text/plain":{schema:{type:"string",format:"binary"}},"text/html":{schema:{type:"string",format:"binary"}},"application/vnd.openxmlformats-officedocument.presentationml.presentation":{schema:{type:"string",format:"binary"}}}},...errors}} },
    "/api/v1/workspaces/{workspaceId}/file": {
      parameters: [workspaceId],
      get: operation("TextFile", 200, { parameters: [filePath] }),
      put: operation("FileMetadata", 200, {
        description: "UTF-8（统一字符编码）文本，无单文件文本大小上限（仅受工作区总存储配额约束）。expectedVersion 为 null 时仅创建，否则为读取到的版本；冲突返回 409。",
        requestBody: { required: true, ...json("WriteTextFile") },
      }),
      delete: operation("DeleteFileResult", 200, { parameters: [filePath, fileVersion] }),
    },
    "/api/v1/definitions": { get: operation("DefinitionPage", 200, {
      description: "当前租户获得授权的已发布定义摘要，最多 100 个版本。kind 区分智能体和工作流；默认版本仅用于未指定 definition 的新会话。",
    }) },
    "/api/v1/studio": { get: operation("StudioState", 200, { description: "工作台开关、服务端判定的发布权限和本租户自定义定义元数据。" }) },
    "/api/v1/studio/agents": { post: operation("AgentDefinition", 200, { requestBody: { required: true, ...json("StudioPublish") },
      description: "仅租户管理员受限发布。expectedVersion=0 创建；更新必须匹配当前版本；相同请求可精确重放。模型、知识源、执行预算继承已授权平台模板；工具只能缩减。不会改变默认定义。" }) },
    "/api/v1/definitions/{id}/versions/{version}": {
      parameters: [
        { in: "path", name: "id", required: true, schema: { type: "string" } },
        { in: "path", name: "version", required: true, schema: { type: "integer", minimum: 1 } },
      ],
      get: operation("AgentDefinition"),
    },
    "/api/v1/sessions": {
      get: operation("SessionPage", 200, { parameters: [...page, { in: "query", name: "projectId", schema: { type: "string", format: "uuid" }, description: "只列出本人指定项目的会话，未指定时返回本人的全部会话。" }] }),
      post: operation("Session", 201, { parameters: [key], requestBody: { required: true, ...json("CreateSession") } }),
    },
    "/api/v1/sessions/{sessionId}": { parameters: [id], get: operation("Session"), patch: operation("Session", 200, {
      requestBody: { required: true, ...json("UpdateSession") }, description: "标题修改、归档和恢复；expectedRevision 是读取到的修订号，冲突返回 409；归档不取消已接受任务。" }) },
    "/api/v1/sessions/{sessionId}/history": { parameters: [id], get: operation("MessagePage", 200, { parameters: page }) },
    "/api/v1/sessions/{sessionId}/upgrade": { parameters: [id], get: operation("SessionUpgrade", 200, {
      description: "只读检查当前版本与同智能体最新授权版本。没有新版本时 idle 为 null。升级须空闲，未声明兼容时需确认。发送时将响应加 action (upgrade 或 keep) 作为 versionChoice，条件变化返回 409。取消无需请求。旧客户端仅自动升级兼容版本。" }) },
    "/api/v1/sessions/{sessionId}/messages": { parameters: [id],
      post: operation("Message", 202, { parameters: [key], requestBody: { required: true, ...json("SendMessage") },
        description:"202 仅表示消息与运行请求已持久化。按认证主体跨副本限制新消息频率与未投递积压；429/503 应按 Retry-After（重试等待时间）退避并复用原幂等键，不能立即无限重试。" }) },
    "/api/v1/sessions/{sessionId}/subscription": { parameters: [id], post: operation("Subscription") },
    "/events/v1/sessions/{sessionId}": { parameters: [id],
      get: {
        description: "服务器发送事件（SSE）。凭据有效期最长 60 秒，到期重新申请订阅凭据并使用游标重连。",
        security: [{ bearerAuth: [], sessionCapability: [] }],
        parameters: [{ in: "header", name: "Last-Event-ID", schema: { type: "string" },
          description: "最后事件标识：sessionId:streamSequence" }],
        responses: { 200: { description: "事件流（Event stream）",
          content: { "text/event-stream": { schema: { type: "string" } } } }, ...errors },
      } },
  },
  components: { schemas, securitySchemes: {
    bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    sessionCapability: { type: "apiKey", in: "header", name: "X-Session-Capability" },
  } },
};
await writeFile(new URL("../openapi.json", import.meta.url), JSON.stringify(document, null, 2) + "\n");

// 内部执行协议独立成文档，不能据此在公网网关创建路由。
const internalNames = ["ObjectRequest","ObjectResult","TeachingResult","TeachingRequest", "MemoryRequest", "MemoryResult", "SettledMessages", "UpgradeCandidate", "PptWorkflowExchange","PptWorkflowProgress","ImageReferences","ImageReferencePixels","RunLease", "RunInputRequest", "SessionRenewal", "SessionOwnership", "ClaimResult", "FinishRun", "ExecutionContext", "ExecutionInput", "AssistantResult", "AssistantMessage", "PresentationOperation", "PresentationProgress", "PresentationJobInput", "PresentationJobPoll", "PresentationJobStatus",
  "WorkspaceCapability", "WorkspaceAuthorizationRequest", "WorkspaceAuthorization", "WorkspaceToolCall", "WorkspaceToolResult", "WorkspaceExecutionResult", "WorkerUsageReport", "ClaimOptions", "WorkerPreview", "WorkerProgress", "UsageRecorded", "ImageOperation", "ImagePrepared",
  "KnowledgeAuthorizationRequest", "KnowledgeAuthorization", "KnowledgeToolCall", "KnowledgeToolResult", "WorkspaceRunReference", "KnowledgeSources", "KnowledgeSourceAuthorization"];
const internalSchemas = { ...schemas, ...Object.fromEntries(internalNames.map(name => {
  const schema = z.toJSONSchema(c[name], { target: "draft-2020-12" }); delete schema.$schema;
  return [name, schema];
})) };
const workerId = { in: "path", name: "runId", required: true, schema: { type: "string", format: "uuid" } };
const body = name => ({ required: true, ...json(name) });
const internal = {
  openapi: "3.1.0", info: { title: "DSH Agent 内部执行协议（Internal Execution API）", version: "0.1.0",
    description: "worker 与 authorization 路径位于运行控制服务；execution/sessions 位于会话服务；execution/tools 位于工作区服务。不同签发者、受众和独立密钥，严禁公开代理。" },
  security: [{ workerAuth: [] }],
  paths: {
    "/internal/v1/settled-messages": { get: operation("SettledMessages", 200, {
      parameters: [{ ...id, in: "query" }], security: [{ chatServiceAuth: [] }],
      description: "运行控制返回本会话终态且已完成必要投影的用户消息标识集合摘要。" }) },
    "/internal/v1/definitions/{id}/versions/{version}/upgrade": { get: operation("UpgradeCandidate", 200, {
      parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } },
        { in: "path", name: "version", required: true, schema: { type: "integer", minimum: 1 } }],
      security: [{ chatServiceAuth: [] }], description: "定义中心核验原版本授权并返回同智能体最新授权版本与兼容判定。" }) },
    "/worker/v1/claim": { post: operation("ClaimResult", 200, { requestBody: { ...body("ClaimOptions"), required: false } }) },
    "/worker/v1/runs/{runId}/knowledge-capability": { parameters: [workerId], post: operation("WorkspaceCapability", 200, { requestBody: body("RunLease"), description: "知识专用能力令牌，独立受众和密钥，不可替代工作区能力。需有效租约和允许知识检索的冻结定义。" }) },
    "/authorization/v1/knowledge": { post: operation("KnowledgeAuthorization", 200, { security: [{ knowledgeServiceAuth: [] }], requestBody: body("KnowledgeAuthorizationRequest"), description: "核验知识工具、源标识、当前工作流步骤和在线租约。知识服务还须检查用户对源的显式授权。" }) },
    "/authorization/v1/knowledge-sources": { post: operation("KnowledgeSourceAuthorization", 200, { security: [{ knowledgeServiceAuth: [] }], requestBody: body("WorkspaceRunReference"), description: "仅向知识服务返回有效租约对应主体和冻结定义的候选源，用于启动前过滤。此元数据接口不授予任何步骤执行或检索权限。" }) },
    "/worker/v1/runs/{runId}/preview": { parameters: [workerId], post: operation("UsageRecorded", 200, { requestBody: body("WorkerPreview"), description: "短期正文预览。有效执行租约与当前模型调用校验，不推进可靠进度序号。" }) },
    "/worker/v1/runs/{runId}/progress": { parameters: [workerId], post: operation("UsageRecorded", 200, { requestBody: body("WorkerProgress"), description: "有效租约下持久化受控状态/正文预览；同序号同正文幂等，冲突或跳号拒绝。每运行最多4096条、32MiB正文；不含内部推理或工具参数。" }) },
    "/worker/v1/runs/{runId}/usage": { parameters: [workerId], post: operation("UsageRecorded", 200, { requestBody: body("WorkerUsageReport"), description: "开始调用必须持有有效租约；最终计量允许同一执行身份在租约失效后补报已经开始的调用，不恢复执行权限。同一调用最终数据不可改写。" }) },
    "/worker/v1/runs/{runId}/objects": {parameters:[workerId],post:operation("ObjectResult",200,{requestBody:body("ObjectRequest")})},
    "/worker/v1/runs/{runId}/teaching": {parameters:[workerId],post:operation("TeachingResult",200,{requestBody:body("TeachingRequest")})},
    "/worker/v1/runs/{runId}/memory": { parameters: [workerId], post: operation("MemoryResult", 200, {
      requestBody: body("MemoryRequest"), description: "按已授权运行的用户和策略处理记忆操作。"
    }) },
    "/worker/v1/runs/{runId}/input": { parameters: [workerId], post: operation("ExecutionInput", 200, { requestBody: body("RunInputRequest") }) },
    "/worker/v1/sessions/renew":{post:operation("SessionOwnership",200,{requestBody:body("SessionRenewal"),description:"续租执行节点已持有的活跃会话归属；不能抢占他人或已过期归属。"})},
    "/worker/v1/runs/{runId}/workspace-capability": { parameters: [workerId], post: operation("WorkspaceCapability", 200, { requestBody: body("RunLease"),
      description: "仅有效租约且已保存输入快照、定义允许工具时签发。令牌最长三十秒，不超过当前租约和运行截止时间。" }) },
    "/authorization/v1/workspace": { post: operation("WorkspaceAuthorization", 200, { security: [{ workspaceServiceAuth: [] }], requestBody: body("WorkspaceAuthorizationRequest") }) },
    "/execution/v1/tools": { post: operation("WorkspaceExecutionResult", 200, { security: [{ workspaceCapability: [] }], requestBody: body("WorkspaceToolCall"),
      description: "列目录、读取和条件写入；用户/租户/工作区由运行控制解析。每次在线授权，写入提交前再次授权。不是跨服务原子撤销，最终授权后的在途提交仍可能完成。" }) },
    "/execution/v1/image": { post: operation("ImagePrepared",200,{security:[{workspaceCapability:[]}],requestBody:body("ImageOperation"),description:"生成图片前检查权限和路径，完成后通过新授权保存 PNG。重复提交返回已有版本。"}) },
    "/execution/v1/image-references": {post:operation("ImageReferencePixels",200,{security:[{workspaceCapability:[]}],requestBody:body("ImageReferences"),description:"按当前运行授权读取精确工作区版本的真实参考图片。"})},
    "/execution/v1/ppt-workflow": {post:operation("PptWorkflowProgress",200,{security:[{workspaceCapability:[]}],requestBody:body("PptWorkflowExchange"),description:"原 PPT-Workflow 固定脚本入口。启动与轮询均在线鉴权；按会话隔离状态，轮询失联中断，不自动重跑。"})},
    "/execution/v1/presentation": { post: operation("PresentationProgress",200,{security:[{workspaceCapability:[]}],requestBody:body("PresentationOperation"),description:"工作区服务异步 PPTX 草稿导出。start/poll 均在线鉴权，轮询须更新能力；绑定运行、尝试与租约。文件发布有版本控制及幂等收据，无视觉审核保证。"}) },
    "/internal/v1/jobs": { post: operation("PresentationJobStatus",202,{security:[{presentationServiceAuth:[]}],requestBody:body("PresentationJobInput"),description:"仅演示文稿服务：由工作区服务创建临时转换任务；不向公网代理。"}) },
    "/internal/v1/jobs/poll": { post: operation("PresentationJobStatus",200,{security:[{presentationServiceAuth:[]}],requestBody:body("PresentationJobPoll"),description:"仅演示文稿服务：相同运行租约查询状态/续期；ready 包含受限二进制数据，只发送到工作区服务。"}) },
    "/worker/v1/runs/{runId}/result": { parameters: [workerId], post: operation("Run", 200, { requestBody: body("FinishRun") }) },
    "/worker/v1/runs/{runId}/heartbeat": { parameters: [workerId], post: { requestBody: body("RunLease"), responses: {
      200: { description: "续期后的到期时间", content: { "application/json": { schema: { type: "object", required: ["leaseExpiresAt"], properties: { leaseExpiresAt: { type: "string", format: "date-time" } } } } } }, ...errors,
    } } },
    "/worker/v1/runs/{runId}/release": { parameters: [workerId], post: { requestBody: body("RunLease"), responses: {
      200: { description: "取消后的停止确认", content: { "application/json": { schema: { type: "object", required: ["released"], properties: { released: { const: true } } } } } }, ...errors,
    } } },
    "/execution/v1/sessions/{sessionId}/messages/{messageId}/context": { parameters: [id,
      { in: "path", name: "messageId", required: true, schema: { type: "string", format: "uuid" } }],
      get: operation("ExecutionContext", 200, { security: [{ runControlAuth: [] }],
        description: "截至目标提问的完整聊天记录，不按总轮数/字符数裁剪；模型上下文由 DSH 管理。序列化历史超过8MiB整体拒绝（413），不会返回裁剪记录。truncated仅兼容旧快照，新响应始终为false。" }) },
    "/execution/v1/sessions/{sessionId}/assistant-results": { parameters: [id],
      post: operation("AssistantMessage", 200, { security: [{ runControlAuth: [] }], requestBody: body("AssistantResult") }) },
    "/execution/v1/sessions/{sessionId}/messages/{messageId}/context/native":{parameters:[id,{in:"path",name:"messageId",required:true,schema:{type:"string",format:"uuid"}}],
      get:operation("ExecutionContext",200,{security:[{runControlAuth:[]}],description:"仅返回当前用户消息、授权绑定与截至本消息的附件元数据；旧文本仅首次迁入原生会话时使用完整历史接口。"})},
  }, components: { schemas: internalSchemas, securitySchemes: {
    workerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "执行服务签发，受众为运行控制；主体为执行节点。" },
    chatServiceAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "Chat 签发，按服务使用独立受众和密钥，携带已验证主体。" },
    runControlAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "运行控制签发，受众为会话服务；携带经授权的用户主体。" },
    workspaceServiceAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "工作区服务签发，独立授权查询凭据，执行器不可持有。" },
    presentationServiceAuth: {type:"http",scheme:"bearer",bearerFormat:"JWT",description:"仅工作区服务持有的演示文稿服务专用签名密钥；30秒有效期。"},
    workspaceCapability: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "运行控制签发的三十秒运行能力令牌，不能调用文件管理接口。" },
    knowledgeServiceAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "知识服务查询在线运行授权的专用凭据。" },
  } },
};
await writeFile(new URL("../execution-openapi.json", import.meta.url), JSON.stringify(internal, null, 2) + "\n");
// Identical path on a different internal service; do not merge it with Workspace's endpoint.
const knowledge = { openapi: "3.1.0", info: { title: "知识访问内部协议（Knowledge API）", version: "0.1.0" },
  security: [{ knowledgeCapability: [] }], paths: {
    "/execution/v1/sources": { post: operation("KnowledgeSources", 200, { requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false } } } }, description: "返回冻结定义候选源与当前用户读取权限的交集，最多16项。只接受空请求体，不接受用户身份、来源选择或凭据；不返回内容、读者或上游地址。与检索接口共享并发门禁；实际检索仍须在线校验租约、步骤及来源权限。" }) },
    "/execution/v1/tools": { post: operation("KnowledgeToolResult", 200, { requestBody: body("KnowledgeToolCall"), description: "只读知识检索：管理员选择 PostgreSQL 全文/结构化/图谱/无向量混合，或 LightRAG。filters 仅接受允许的结构化字段等值过滤；mode 仅控制 LightRAG 检索。检索前后在线授权，来源需定义与用户双重授权；不接收任意 URL、SQL、Cypher 或凭据。返回有界证据，不包含上游路径元数据。" }) },
  }, components: { schemas: internalSchemas, securitySchemes: {
    knowledgeCapability: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "运行控制签发，知识专用受众与 scope，最长30秒；执行节点凭据不可替代。" },
  } } };
await writeFile(new URL("../knowledge-openapi.json", import.meta.url), JSON.stringify(knowledge, null, 2) + "\n");
const supportSchemas = Object.fromEntries(["QuotaReserve", "QuotaClose", "QuotaUsage", "AuditRecord", "AuditPage", "ErrorEnvelope", "ModelUsageEvent", "ModelUsageSummary", "PointsBalance", "PointsLedgerPage"].map(name => {
  const schema = z.toJSONSchema(c[name]); delete schema.$schema; return [name, schema];
}));
const ack = field => ({
  responses: {
    200: {
      description: "幂等确认",
      content: { "application/json": { schema: {
        type: "object", required: [field], additionalProperties: false, properties: { [field]: { const: true } },
      } } },
    },
    ...errors,
  },
});
const support = { openapi: "3.1.0", info: { title: "配额与审计内部协议（Support API）", version: "0.1.0" },
  security: [{ controlAuth: [] }], paths: {
    "/control/v1/reserve": { post: { requestBody: body("QuotaReserve"), ...ack("reserved"), description: "预留保守输出预算；开启积分后冻结模型计价版本与员工积分，缺价或余额不足不放行。不退还当日词元预算。" } },
    "/control/v1/close": { post: { requestBody: body("QuotaClose"), ...ack("closed"), description: "释放并发；未知运行保留关闭墓碑。expectedCalls 是运行控制确定的调用总数，全部计量结清后才释放积分余留。" } },
    "/control/v1/usage": { post: { requestBody: body("ModelUsageEvent"), ...ack("recorded"), description: "运行控制提供已验证调用元数据；核对预留所有者，乱序去重。已有积分快照的运行按次原子扣费，未知用量/不足余额保留待结算；确认只表示可靠入库。" } },
    "/control/v1/records": { post: { security: [{ producerAuth: [] }], requestBody: body("AuditRecord"), ...ack("recorded"), description: "位于审计服务。接收运行、会话及工作区变更元数据白名单；生产者必须与验证后的签发身份一致，同事件标识的不同正文冲突。" } },
    "/internal/v1/quota": { get: operation("QuotaUsage", 200, { security: [{ apiAuth: [] }] }) },
    "/internal/v1/points": { get: operation("PointsBalance",200,{security:[{apiAuth:[]}]}) },
    "/internal/v1/points/ledger": { get: operation("PointsLedgerPage",200,{security:[{apiAuth:[]}],parameters:page}) },
    "/internal/v1/usage": { get: operation("ModelUsageSummary", 200, { security: [{ apiAuth: [] }], parameters: usageDay }) },
    "/internal/v1/audit": { get: operation("AuditPage", 200, { security: [{ apiAuth: [] }], parameters: page }) },
  }, components: { schemas: supportSchemas, securitySchemes: {
    controlAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "运行控制签发，配额和审计使用不同受众及不同密钥；不能被执行器凭据替代。" },
    producerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "运行控制、会话、工作区分别使用独立密钥签发，只允许写入自身生产者记录；不能用于本人查询。" },
    apiAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "前端聚合服务签发，携带已验证用户，只能查询本人数据，不能预留或写审计。" },
  } } };
await writeFile(new URL("../support-openapi.json", import.meta.url), JSON.stringify(support, null, 2) + "\n");
