# 本机附件功能部署与真实验收

日期：2026-11-25。部署方式：Windows 原生进程，不使用 Docker（容器）或 Kubernetes（容器编排平台）。网页入口：[本机平台](http://localhost:3000)。仅绑定本机回环地址。

## 部署结果

- PostgreSQL（关系型数据库）、SeaweedFS（文件存储）、Redis（共享缓存）、NATS（消息系统）、Keycloak（身份服务）及 11 个应用服务启动并就绪；Prometheus（指标监控）和 Jaeger（调用链追踪）就绪。
- 迁移前检查没有排队／运行中的任务，也没有未发布的运行请求。原数据库有 22 个会话，没有重建数据库或重新导入定义。
- 迁移前生成完整数据库备份及私有配置备份，位置为 `.local/native/backups/retention-2026-11-25T13-41-09-915Z/`。当时原生附件目录尚不存在，无旧附件原文件需要备份。
- Chat（会话服务）从第 6 版升级到第 9 版；Workspace（工作区服务）及 Run Control（运行控制服务）等按当前代码完成待应用迁移。
- `.local/native/.env` 已设置下列配置并由实际运行进程加载：

```dotenv
DSH_ATTACHMENT_TTL_SECONDS=604800
DSH_ATTACHMENT_CLEANUP_INTERVAL_SECONDS=300
DSH_ATTACHMENT_CLEANUP_GRACE_SECONDS=7200
```

新附件自上传成功起保留 7 天；过期后禁止新读取，最早两小时后清理磁盘文件。旧附件不被追溯设置期限，生成的工作区文件不受此策略影响。

## 真实验收

使用本机已有测试账户，通过真实网页会话 Cookie（浏览器会话凭据）与 CSRF（跨站请求伪造）保护访问接口；凭据没有写入报告。使用合成 Word 文档和专门的过期测试文件，不使用用户业务文件。

| 检查 | 结果 |
|---|---|
| 网页 HTTP 200、真实身份登录、配置接口返回 7 天 | 通过 |
| Word 上传、7 天到期时间、下载字节一致 | 通过 |
| 另一个用户下载同一附件返回 404 | 通过 |
| DeepSeek 真实模型通过 DSH 原生文档工具读取 Word 表格金额 | 通过，回答包含文件中的金额 42 |
| 运行完成及持久化 `attachment.read`（文档读取）进度 | 通过 |
| 专用测试附件过期后返回 HTTP 410（资源已失效） | 通过 |
| 调用与后台任务相同的清理实现，在真实数据库／目录回收测试原文件并保留元数据 | 通过 |
| 全平台状态检查、回环地址监听检查 | 通过 |

为即时验证过期路径，仅将本次创建的合成草稿附件到期时间调至过去；没有调整其他附件，也没有等待 7 天。真实 Chat 后台清理任务已启动，验收中的物理回收由相同实现主动执行一次，并非等待周期触发。

验收脚本：`dsh-agent-deploy/native/attachment-smoke-test.mjs --live-model`。需显式参数，执行会发起真实付费模型请求并创建测试附件／对话。

成功运行标识：`01a212f5-d30c-70eb-b603-a440c9db6785`；会话标识：`01a212f5-d28e-71ea-99a0-5ea499e15dbb`。验收会话与合成 Word 附件保留，附件按 7 天策略到期。

## 本次修复

首次真实对话发现新版 DSH 的 Messages API（消息接口）与旧根地址配置不匹配，错误地请求 `/v1/messages`，官方服务返回 404。已在执行服务适配器中将官方根地址／旧 `/v1` 配置转换到 `/anthropic`，最终请求 `/anthropic/v1/messages`；模型能力发现仍使用原来的 `/models`。

没有改变用户的模型密钥或模型参数。新增真实适配器的离线请求路径测试通过，类型检查和执行服务构建通过；重启执行服务后真实 Word 对话通过。首次失败的验收会话保留为诊断记录，没有自动重放用户任务。

## 证据与边界

### 2026-11-26 本机恢复启动验证

本次检查发现服务已停止，随后通过原生启动脚本恢复运行，未使用 Docker（容器运行平台）或 Kubernetes（容器编排平台）。全部 11 个应用服务的就绪接口返回 200，网页可访问，真实 Cookie（浏览器会话凭据）登录成功，附件配置返回 `retentionSeconds=604800`（7 天）及 `maxDocumentBytes=null`（无业务层单文档大小上限）。验证完成后已退出测试登录。

本次没有重复调用付费模型；真实 Word（文字处理文档）解析与模型对话结论来自上面的 11 月 25 日验收。恢复启动记录：`.local/native-resume-start.log`；接口验证记录：`.local/native/test-reports/resume-latest.json`。

原始日志和机器可读报告保存在本机未提交目录：

- `.local/native/test-reports/attachment-live-latest.json`
- `.local/native/test-reports/retention-deployment-prepare.json`
- `.local/native-retention-migrate.log`
- `.local/native-retention-status.log`
- `.local/native-provider-test.log`

本次结论是本机可用性验收，不是公网生产、高并发或所有文档版式质量验收。通过了真实网页登录协议和接口访问，未进行浏览器视觉操作验收。PPTAgent 的 Linux 渲染环境和扫描件 OCR（光学字符识别）不属于本次启用范围。
