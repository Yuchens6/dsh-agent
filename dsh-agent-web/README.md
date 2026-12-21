# dsh-agent-web：智能体工作台

已增加“个人项目”页面：创建／重命名项目，在项目内开始多个对话并预览共享文件。第一版仅本人使用，不提供成员协作或已有会话搬迁；本机已部署，见[项目说明](../docs/projects.zh-CN.md)。

独立的 Web（网页）前端，采用浏览器原生 JavaScript（脚本语言）、CSS（层叠样式表）及 TypeScript（类型化脚本语言）静态服务，复用既有依赖，不请求外部字体或图标资源。

功能：租户智能体／工作流目录、独立技能库上传及按版本选择、工作流配置、受限版本发布、指定版本会话、实时对话和步骤状态。智能体编辑页复用库技能，不新建技能正文；旧版内嵌技能只读兼容。完整设计、权限与启用步骤见[工作台说明](../docs/agent-studio.zh-CN.md)。

独立技能库可直接上传 ZIP（压缩包），无需编辑智能体；支持个人与租户共享、更新版本、启停和只读预览。默认由 DSH（DeepSeek 智能体执行框架）在授权范围内选择，也可配置指定版本或关闭独立库。仅支持指令与文本资源，见[技能包格式与部署](../docs/skill-library.zh-CN.md)。

点击“运行”仅打开内存草稿，首次消息被接受后才写入会话和历史。页面首发调用 `POST /api/v1/sessions/start`（原子创建会话并接受消息），后续消息沿用已有接口；首发网络重试复用原正文和幂等键。未发送草稿刷新即丢失，历史空会话不自动删除。验收见[首次消息创建会话报告](../docs/testing/conversation-start-report-2026-10-16.zh-CN.md)。

```powershell
# 仓库根目录执行
npm run build
npm run dev:web
```

默认访问 `http://localhost:3000`。需要已启动并升级后的后端及 Keycloak（身份平台）；只启动网页不会自动迁移数据库、创建管理员或启用发布。

| 环境变量 | 默认值及用途 |
| --- | --- |
| `HOST`、`PORT` | `127.0.0.1`、`3000`；仅本机监听 |
| `WEB_ORIGIN` | `http://localhost:3000`；校验请求主机和来源 |
| `API_URL` | `http://127.0.0.1:8080`；业务聚合接口 |
| `STREAM_URL` | `http://127.0.0.1:8082`；事件服务 |
| `IAM_ISSUER` | `http://127.0.0.1:8081/realms/agent-local` |
| `IAM_CLIENT_ID` | `agent-web`；公共授权码客户端 |
| `IAM_EMAIL_CLIENT_ID` | 默认未启用；原生配置完成后使用 `agent-web-email` 展示验证码入口 |
| `DATABASE_URL` | 必填；仅可访问 `web` 模式的 PostgreSQL（关系数据库）连接 |
| `WEB_SESSION_ENCRYPTION_KEY` | 必填；32 字节随机密钥的 64 位十六进制表示，不提交仓库 |
| `WEB_SESSION_REDIS_URL` | 可选，启用跨实例加密会话快照缓存，生产远程连接要求带认证的 `rediss://`。主库仍按批验证每个登录会话，详见 [P2-A 说明](../docs/p2a-database-throughput.zh-CN.md) |
| `WEB_SESSION_IDLE_SECONDS` | `1800`；空闲会话有效期（秒） |
| `WEB_SESSION_ABSOLUTE_SECONDS` | `43200`；绝对有效期（秒），不小于空闲期，最多 7 天 |

网页服务现在承担 BFF（面向前端的后端）登录边界：浏览器只持有 HttpOnly（脚本不可读）会话 Cookie（浏览器会话标识），令牌在服务端加密存入专用数据库。刷新网页、重开页面、重启网页服务可恢复尚未过期的登录。网页服务不需要模型密钥或内部服务签名密钥，但需要专属数据库连接和会话加密密钥。

首次运行前必须建 `web` 模式并执行 `node dsh-agent-web/dist/migrate.js`，环境变量通过安全配置注入。已有原生部署的升级命令、安全边界、退出语义及测试见[登录会话说明](../docs/web-sessions.zh-CN.md)。

发信提供方只在身份平台配置，不向网页传递 Resend 密钥或阿里云 SMTP（简单邮件传输协议）密码。邮箱登录和提供方切换见[邮箱登录文档](../docs/email-login.zh-CN.md)。

隔离 UI（用户界面）夹具：构建后执行 `node tests/studio-preview.mjs`，访问 `http://localhost:3080`。其账号、发布、会话和回答均为内存模拟，不连接真实平台，停止即丢弃，不可用作部署方式。

真实工作台验收：先按[工作台说明](../docs/agent-studio.zh-CN.md)启用本地服务并准备 `studio-local-check`（本机验收定义），再执行 `node dsh-agent-deploy/native/studio-test.mjs --live-model`。验证真实登录、发布权限、不可变版本、会话隔离、原生技能与工作流、同源事件恢复；会产生少量模型费用并保留合成会话。省略 `--live-model`（真实模型开关）只做权限和版本检查。结果位于受保护的 `.local/native/studio-verification-*.json`，不包含口令或令牌。
