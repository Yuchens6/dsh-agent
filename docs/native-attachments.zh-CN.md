# DSH 原生图片上传与分析

实现日期：2026-11-06。初版使用 DSH 0.1.1-rc.2，2026-11-13 已[升级至 0.2.2-rc.2](dependency-upgrade-2026-11-06.zh-CN.md)，附件模型接口现为 Messages API（消息接口）与 `/v1/files`。

## 支持范围

图片部分接入 DSH 原生 PNG、JPEG、WebP、GIF 附件。2026-11-22 已新增 PDF、DOCX、XLSX、PPTX、TXT、MD、CSV、JSON，详见[通用文档说明](document-attachments.zh-CN.md)；压缩包未开放。图片必须交给支持图片输入的模型，例如 DSH 内置目录声明的 `deepseek-v4-flash-vision-exp`。账户是否有该模型权限，仍由模型服务决定。

聊天输入框支持选择图片、查看上传状态、失败重试和移除草稿。只上传不创建会话，首次发送才创建会话并关联附件。只发图片时页面补充“请分析上传的附件内容。”。历史消息和文件树的“上传附件”分组显示文件名，点击下载 DSH 规范化后的图片。

这些附件不是工作区中可被 `workspace.read` 读取的文本文件，也不会覆盖 Agent（智能体）生成的文件。上传图片当前没有自动文字总结；原有生成文件总结流程保持独立。

## 请求链路与职责

1. Web（网页服务）复用登录 Cookie（浏览器会话凭据）和 CSRF（跨站请求伪造）保护，向 API（应用接口服务）代理上传。浏览器将图片字节编码为 Base64（六十四进制编码），不发送本机路径。
2. Chat（会话服务）验证主体和幂等键，检查磁盘空间并预留在途写入空间，然后调用 `admitEncodedImages` 与 `LocalAttachmentStore`。DSH 负责解码、格式识别、尺寸与像素限制、方向处理、规范化和内容散列存储。平台不实现另一套图片解析器。
3. 平台返回附件 UUID（通用唯一标识符）及规范化图片引用，不公开磁盘目录或模型文件标识。发送消息时提交 `attachmentIds`，由服务重新检查每个附件的所有者。消息、附件关联和运行请求在同一数据库事务内写入。
4. Runtime（执行服务）导入完整消息历史，把图片引用转换为 DSH `ImageBlock`（图片消息块）；当前提问和历史图片均交给 DSH 管理上下文。工作流步骤也复用该原生消息链路。
5. DSH 的 DeepSeek 适配器调用 Files API（文件接口），使用原生 `DeepSeekFileStore` 和持久上传索引缓存远端文件标识。图片请求投影、文件标识过期处理和内联图片回退均由 DSH 决定，平台不另造上传协议。

## 部署

先执行 `npm run build`。Chat 数据库迁移必须升级到 **9**（图片初版为 7，文档支持为 8）；执行服务、API、Web 与 Chat 一起更新。

原生本机启动器 `dsh-agent-deploy/native/platform.mjs` 已为 Chat 和 Runtime 注入同一个绝对路径，默认：

```text
D:\code\dsh\.local\native\attachments
```

可在原生部署的私有配置 `.local/native/.env` 指定 `DSH_ATTACHMENT_ROOT` 覆盖默认值。独立启动服务时，两个进程必须显式设置相同的 `DSH_ATTACHMENT_ROOT`；未配置时 Chat 返回“上传未启用”，执行器也不会回退到操作系统用户的默认 DSH 目录。

已有原生部署可使用其迁移入口：

```powershell
node dsh-agent-deploy/native/platform.mjs migrate
```

随后按原有部署流程重启上述服务。迁移入口会执行全部服务待应用迁移，操作前应备份数据库。本次实现没有直接迁移或重启用户当前运行中的实例。

每个主体的 DSH 目录是 `DSH_ATTACHMENT_ROOT/<SHA256([tenantId, uid])>`。SHA-256 是安全散列算法；同时纳入租户和用户以避免跨租户重名。授权依靠服务端身份与数据库校验，不能仅凭散列目录保密。数据库和附件目录需要一起备份。

多机器部署时 Chat 与 Runtime 必须访问同一持久共享文件系统，并支持 DSH 的原子写入和文件锁。当前未提供基于 S3（对象存储接口）的 DSH 原生附件适配器，也没有自动修改 Docker（容器运行工具）或 Kubernetes（容器编排系统）的存储挂载。

## 容量与边界

- 平台入口每张原图最多 4 MiB（四个二进制兆字节）、每条消息最多 4 个混合附件；文档不设独立单文件上限，受磁盘可用空间及运行资源约束。这是上传服务容量控制，不修改模型上下文或输出额度。
- 已取消每用户 256 条附件记录和 128 MiB 累计容量限制；每个 Chat 进程最多同时执行两次附件上传。数据库事务与主体锁用于请求幂等，磁盘可用空间和本进程在途预留用于上传空间检查。具体失败处理与多进程边界见[通用文档说明](document-attachments.zh-CN.md)。
- DSH 自身继续执行图片像素/尺寸校验。当前本地存储会限制规范化图片大小并缩放，GIF 仅保留首帧；下载不保证与原图逐字节相同。
- 相同上传幂等键和相同正文返回同一附件；正文不同返回 409。同一个内容使用不同幂等键会产生不同平台记录，底层图片按 DSH 散列复用。
- 不确定的消息发送失败必须以原文、原附件列表和原幂等键重试，防止重复会话或重复运行。附件尚在上传或上传失败时禁止发送。
- 草稿“移除”仅移出当前待发送列表，不删除服务器附件。已支持[可配置的自动过期清理](attachment-retention.zh-CN.md)，默认关闭；尚无手动删除及孤立对象清理；草稿仍占用实际磁盘空间。
- 图片规范化异常会释放数据库预留。进程被强制杀死时可能留下待上传记录或孤立本地对象；相同幂等键仍处于待处理时返回 503，需要管理员核对存储与数据库后处理，不能盲目自动重放已有消息。
- 不支持图片的模型不会被平台静默切换为视觉模型。应在智能体配置中选用有权限的图片模型；否则执行可能失败。文件名作为显示内容处理，不作为磁盘路径执行。

## 接口

| 接口 | 用途 |
|---|---|
| `GET /api/v1/attachments/config` | 当前上传开关与格式、容量 |
| `POST /api/v1/attachments` | 上传图片；必填 `Idempotency-Key`（幂等键） |
| `GET /api/v1/attachments/{id}/download` | 当前用户下载规范化图片 |
| `GET /api/v1/sessions/{id}/attachments` | 当前用户会话已发送的附件分页 |
| `POST /api/v1/sessions/start` | 首次消息可携带 `attachmentIds` |
| `POST /api/v1/sessions/{id}/messages` | 后续消息可携带 `attachmentIds` |

上传正文示例：

```json
{"name":"示意图.png","mediaType":"image/png","data":"图片字节的Base64编码"}
```

`name` 为显示名称；`mediaType` 为图片媒体类型；`data` 为原图字节编码。调用方不能自行提交可信图片引用、任意文件路径或远程地址。所有下载和消息引用均重新验证当前用户归属。

接口定义见 `dsh-agent-contracts/openapi.json`。测试见 `tests/attachments.test.ts`、`tests/web-attachments.test.mjs`。
