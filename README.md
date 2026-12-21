# DSH 多租户智能体平台

[个人长期记忆插件](docs/personal-memory.zh-CN.md)支持同一租户内的个人跨会话记忆。管理员配置智能体的记忆重点，用户在“我的记忆”自主开启并审批。部署需要运行控制数据库第 14 版迁移。

高并发部署与验收请先阅读 [P2-A 会话与数据库迁移](docs/p2a-database-throughput.zh-CN.md) 和 [P2-B 至 P2-D 分布式调度、文件下载与万用户压测](docs/p2-distributed-capacity.zh-CN.md)。报告分开记录持续吞吐、同时在线连接和突发受理能力。

2026-11-26 新增 [DSH 通用 PPT 生成插件](dsh-agent-ppt/README.md)：原生 `presentation.create` 工具可直接生成可编辑演示文稿，复用工作区授权、版本、会话文件树和下载，不需要 PPTAgent 或 WSL。新增“通用 PPT 助手”授权模板。

2026-11-25 已完成[本机实际部署与文档验收](docs/testing/attachment-live-report-2026-11-25.zh-CN.md)：网页及后端均已启动，真实 Word 上传、模型读取和过期回收通过；新附件保留 7 天，Chat 第 9 版迁移已生效。修复升级后模型接口路径不匹配导致的 404。入口 http://localhost:3000 。

2026-11-25 新增[上传附件自动过期与清理](docs/attachment-retention.zh-CN.md)：保留时间可配置，默认关闭；过期拒绝新读取、保留聊天历史，延迟清理并检查共享引用。部署需 Chat 第 9 版迁移和服务更新。

2026-11-22 新增[通用文档上传与解析](docs/document-attachments.zh-CN.md)：支持 PDF、DOCX、XLSX、PPTX、TXT、MD、CSV、JSON，复用 DSH 原生文件消息及社区解析插件，支持会话授权读取、分页与原文件下载。需 Chat 第 8 版迁移和服务更新；在线实例尚未更新。

2026-11-13 继续[更新平台依赖](docs/dependency-upgrade-2026-11-06.zh-CN.md)：全部 DSH 包统一到 `0.2.2-rc.2`，包管理器固定为 npm `11.21.2`，更新锁文件与安装验证。模型服务需支持 Messages API（消息接口）。

2026-11-06 更新[平台 DSH 依赖与兼容适配](docs/dependency-upgrade-2026-11-06.zh-CN.md)：统一到 `0.2.2-rc.1`，接入新版消息接口、原生 PTC 工作流与技能依赖，修复用量映射。Node.js 最低版本为 24.9.0；在线进程尚未重启。

2026-11-06 新增[DSH 原生图片上传](docs/native-attachments.zh-CN.md)：网页上传 PNG/JPEG/WebP/GIF，发送后关联会话，使用 DSH 原生附件与模型文件接口分析，并支持历史图片和附件下载。需 Chat 第 7 版迁移、共享附件目录和视觉模型；当时尚不支持通用文档，现已由第 8 版迁移扩展，当前在线实例尚未更新。

2026-11-05 新增[文件自动总结](docs/file-summaries.zh-CN.md)：后台复用 DSH 总结已保存文件，按版本校验，文件树只展示文件名与总结，文件名可点击下载。需工作区第 7 版迁移与独立总结进程；尚未启用本机付费模型调用。

2026-11-05 新增[会话文件树](docs/session-file-tree.zh-CN.md)：按会话持久关联 Agent 生成／修改的文件，目录树支持折叠、预览和下载，标记共享文件更新或删除；提供历史关联回填工具。部署需工作区第 6 版迁移与服务更新。

2026-11-05 完成[生成文件下载](docs/file-downloads.zh-CN.md)：对话文件变更和项目文件列表提供下载，支持现有文本文件与 PPTX 草稿，保留原文件名和字节，校验用户权限与指定版本。代码已补齐，在线服务尚未更新。

2026-11-01 新增[技能调用追踪](docs/skill-observability.zh-CN.md)：补齐用户显式加载、模型加载及资料读取的持久记录，对话页可按运行查询名称、版本、步骤、结果和耗时。

2026-10-24 新增[文件变更与 Diff（差异比较）](docs/file-diff.zh-CN.md)：按运行记录实际文件提交，对话与项目页面可查看逐行差异；代码和自动化验证已完成，部署需执行工作区第 5 版迁移并更新服务。

本工作区保存独立服务项目，使用 TypeScript（带类型的 JavaScript）和 npm workspaces（包工作区）
进行本地联调。每个服务独立编译、独立启动，仅依赖公共协议包，不导入其他服务的内部代码。
上游 `deepseek-harness`（DeepSeek 智能体执行框架）保持独立。

项目交接入口：[项目 Wiki（知识库）](docs/WIKI.zh-CN.md)，汇总当前架构、服务职责、权限边界、接口、积分、实时反馈、部署状态与待完成事项。

2026-10-23 新增 [PPTAgent 演示文稿接入](docs/pptagent-integration.zh-CN.md)：DSH 原生导出工具、独立隔离转换服务、版本化产物与鉴权下载。默认关闭，仅支持未经过视觉审核的 PPTX 草稿；WSL 安装和真实转换验收尚未执行，未改变现有部署配置。

2026-10-16 已接入[独立技能库](docs/skill-library.zh-CN.md)：上传技能 ZIP（压缩包）后，DSH（DeepSeek 智能体执行框架）可在执行用户授权范围内自动选择，无需先编辑智能体。支持个人／租户共享、不可变版本、指定版本策略和只读文本资源；186 项回归及真实模型加载通过，详见[验收报告](docs/testing/skill-library-report-2026-10-16.zh-CN.md)。

2026-10-15 新增[邮箱验证码登录与发信提供方接口](docs/email-login.zh-CN.md)：复用 Keycloak（身份平台），支持本地 Mailpit、Resend、阿里云的统一配置与显式切换；151 项自动化回归通过。Resend 为新模板默认值，但未自动切换本机配置、未验证真实云邮件投递。

新增 [Agent Studio（智能体工作台）](docs/agent-studio.zh-CN.md)：`dsh-agent-web` 支持技能、工作流配置和受限发布，租户成员可选择已有流程创建会话。137 项回归通过；经批准已完成本机持久启用，并在真实浏览器验证管理员发布、成员运行与 DeepSeek 两步工作流，访问 `http://localhost:3000`。不代表生产或高并发验收完成。

2026-10-11 已完成[本地测试报告](docs/testing/local-test-report-2026-10-11.zh-CN.md)：130 项回归、38 项本机验收及两轮真实模型对话通过；[测试用例与复现方法](docs/testing/local-test-cases.zh-CN.md)包含执行脚本、预期结果与测试边界。此结论不代表生产或高并发验收通过。

2026-10-10 已完成 [Windows 原生本机部署与全链路验收](docs/native-deployment.zh-CN.md)，不用 Docker 或 Kubernetes：10 个应用服务及 PostgreSQL、Keycloak、NATS、SeaweedFS 已启动，真实登录、模型对话、流式输出、文件隔离、无向量知识检索、原生技能与工作流通过。当前为回环地址上的开发验证环境，无前端，积分计费未启用；以下阶段记录保留其发生时的状态。

2026-10-08 已使用环境文件完成 [真实模型与 DSH 执行测试](docs/live-model-test.zh-CN.md)：普通对话、原生技能和条件工作流通过。仅启动测试子进程，不代表全部平台已部署。

新增 [无向量 RAG（检索增强生成）](docs/nonvector-rag.zh-CN.md)：管理员按知识源选择全文、结构化、纯图谱或混合模式，均使用 PostgreSQL，不需要向量模型；兼容原 LightRAG 后端。提供独立只读账号配置、迁移、语料导入与示例，未自动改变本机服务或导入用户数据。

第十八阶段接入 [DSH 原生技能](docs/native-skills.zh-CN.md)：官方目录与加载器取代全部技能正文的系统提示词拼接，支持按需加载和 `/技能名` 显式调用；平台只保留批准内容、权限与共享预算。2026-10-07 全量检查通过，123 项测试全部通过；跨轮原生会话持久化仍未实现。

第十四阶段接入 [LightRAG 知识图谱检索](docs/lightrag-integration.zh-CN.md)：新增独立知识访问服务、只读知识工具、
定义与用户双重授权和图谱/文档证据返回。代码与模拟链路已验证；真实 LightRAG、向量模型及文档入库尚未部署验收，默认定义未切换。

第十三阶段新增实时状态和模型正文预览，最终答案使用完整快照确认；后端协议已接通，前端未实现。
部署需 Run Control（运行控制服务）第 7 版迁移，详见 [实时反馈说明](docs/realtime-feedback.zh-CN.md)。

## 已实现的链路

用户令牌 → `dsh-agent-api`（前端聚合服务）→ `dsh-agent-chat`（会话服务）→
PostgreSQL（关系型数据库）事务发件箱 → NATS JetStream（持久化消息流）→
`dsh-agent-stream`（事件流服务）。

当前可以创建会话、提交消息、查询历史、申请订阅凭证和接收持久化事件。
新增工作区文件管理和定义中心：Chat 向 Workspace（工作区服务）取得授权工作区，
向 Catalog（定义中心）取得租户默认版本，创建会话时保存绑定。
新增 Run Control（运行控制服务）：消息同时保存独立运行请求，由持久队列进入调度器，
支持执行租约、取消、结果回传和运行状态查询。已接入 DSH 子进程执行器，通用模板默认关闭；本机原生部署已显式启用并完成完整链路验证，生产验收仍未完成。
执行输入已支持按有效租约获取、精确定义版本授权和快照冻结；
成功回答通过可靠投影写回会话，投影完成前同一会话不启动下一轮。
执行器工具入口已提供运行绑定能力令牌、在线租约检查和受限文件操作；
能力令牌不等于宿主文件权限，执行器不挂载用户共享目录、不注册本地命令工具。
`202` 只表示消息与待发布运行请求已保存，没有执行端时任务保持排队。
新会话的 `workspaceId` 已绑定；旧数据空绑定保留兼容，未擅自回填。

| 项目 | 本轮交付 |
| --- | --- |
| `dsh-agent-edge` | 既有网关；增加订阅凭证请求头和令牌受众约束 |
| `dsh-agent-contracts` | 请求、响应、事件协议及 OpenAPI（开放接口描述规范）文档 |
| `dsh-agent-api` | 身份校验、输入验证、内部调用、错误映射 |
| `dsh-agent-chat` | 数据归属、分页、幂等写入、事务发件箱、订阅授权、执行上下文与助手历史 |
| `dsh-agent-stream` | 订阅认证、事件重放、心跳、背压、连接释放 |
| `dsh-agent-iam` | Keycloak（身份管理平台）本地身份域和客户端配置 |
| `dsh-agent-workspace` | 用户工作区、S3（简单存储服务）文本对象、版本检查、额度、垃圾回收与运行受限工具 |
| `dsh-agent-catalog` | 已审核定义、不可变版本、租户授权与默认版本 |
| `dsh-agent-run-control` | 独立持久任务队列、调度、租约、取消、输入快照、结果投影、事件和工作区能力授权 |
| `dsh-agent-runtime-dsh` | 最小 DSH 核心、单次运行子进程、已审核技能、受限工具、预算与取消 |
| `dsh-agent-quota` | 用户/租户并发、保守预算、供应商用量、公司分配员工积分、可配置计价与幂等结算、本人余额/流水 |
| `dsh-agent-audit` | 运行、会话与文件变更元数据审计、独立生产者认证、可靠投递、追加写保护与本人查询 |
| `dsh-agent-knowledge` | 授权 LightRAG 图谱/向量检索、固定源、短期能力和在线租约校验；不开放任意外部工具 |
| `dsh-agent-deploy` | 容器构建、本地依赖、数据库角色、集群清单及内部监控告警模板 |

## 构建与测试

需要 Node.js 24（JavaScript 运行环境）和 npm（包管理工具）。

```powershell
npm ci
npm run check
```

默认运行数据库和服务测试。数据库测试使用 PGlite（基于 WebAssembly 的 PostgreSQL 引擎），
执行实际迁移和事务 SQL（结构化查询语言），不依赖 Docker（容器运行工具）。
这不能替代原生 PostgreSQL 多连接锁竞争测试。
测试文件并行数固定为 4，避免同时初始化大量兼容数据库和子进程导致本机资源争抢；各测试内部并发断言仍执行。

如果有 NATS Server（NATS 消息服务器）可执行文件，可启用真实消息代理集成测试：

```powershell
$env:NATS_SERVER_BIN = "绝对路径/nats-server.exe"
npm run check
```

测试会启动仅监听本机回环地址的独立进程，使用独立临时目录，并在结束时清理。
未设置变量时，这一项会明确标记为跳过。

## 本地启动

启动 Docker 引擎后，在本目录运行：

```powershell
node dsh-agent-deploy/init-dev.mjs
# 按部署说明配置已有 S3 兼容存储及私有桶后，再启动全部服务。
docker compose --env-file dsh-agent-deploy/.env -f dsh-agent-deploy/compose.yaml up --build -d
```

初始化脚本生成随机凭据并补充缺失设置，不覆盖已有配置。S3 占位配置需手工替换。
已有数据库卷须先运行新增角色升级步骤，不要删除数据卷重新初始化。凭据文件已经从版本控制和
容器构建上下文中排除。

本地 API 地址为 `http://localhost:8080`，IAM（身份与访问管理）地址为
`http://localhost:8081`，事件服务地址为 `http://localhost:8082`。数据库、消息代理和
Chat、Workspace、Catalog 和 Run Control 没有宿主机端口。这个部署用于本地调试，不代替公网 TLS（传输层安全）
网关部署，也未包含前端页面。

执行器默认不领取任务，启用前需配置模型密钥并检查已有排队任务；详见
[DSH 执行服务](dsh-agent-runtime-dsh/README.md)。接口定义见 [OpenAPI 文档](dsh-agent-contracts/openapi.json)，联调方式见
[部署说明](dsh-agent-deploy/README.md)，实际完成范围见
[实现状态](docs/implementation-status.zh-CN.md)。

第七阶段新增配额和审计基础版，运行控制下发输入之前强制预留；配额故障不允许无预算执行。
会话支持标题修改、归档/恢复和修订号冲突检查；定义中心支持受控命令撤销指定租户的版本授权。
归档与撤销都不等于取消已接受任务，配额预留不等于真实模型账单。
第八阶段增加会话与工作区的事务审计发件箱，以及三个关键服务的独立凭据监控端点。
已提供 [监控接入与告警模板](dsh-agent-deploy/monitoring/README.md)，但未部署监控服务器或通知接收器。
第九阶段接入 [模型用量采集与统计](docs/model-usage.zh-CN.md)：逐次记录调用，显式区分未知和待报用量，
通过 `GET /api/v1/usage` 查询本人日统计；不接支付、不退还保守预留，未调用真实模型验收。
第十阶段增加 [服务端工作流](docs/workflow.zh-CN.md)：顺序步骤、条件跳过、持久进度与步骤工具子集。
不提供任意代码、并行图编排或自动恢复；示例定义不会自动发布，已有会话不切换版本。
第十一阶段增加 [积分账户与结算](docs/points-billing.zh-CN.md)：实际报告用量乘配置价格，再按可配置比例换算积分；
公司积分硬分配到员工账户，运行前固定计价版本，按次幂等扣费。默认关闭，须先执行配额第三版迁移并配置价格和账户。
没有支付充值、退款或公司管理员自助接口；单次冻结额不保证实际费用绝不超出。
第十二阶段新增 [高并发保护](docs/high-concurrency.zh-CN.md)：入口在途限制、跨副本新消息限流、未投递积压门禁、
数据库等待上限、连续并行投递、主体调度并发与等待老化、多执行槽。新增本机合成负载脚本及失败记录，不宣称一万 QPS 已达标。
其余非前端缺口见 [后端后续清单](docs/backend-remaining.zh-CN.md)。
