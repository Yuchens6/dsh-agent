# PPTAgent（演示文稿工具链）接入

更新：2026-10-23。**本轮完成代码接入，默认关闭；未安装 Ubuntu（Linux 发行版），未运行真实转换或付费模型。** 按用户要求使用本机 WSL（适用于 Linux 的 Windows 子系统），不用 Docker（容器工具）或 Kubernetes（容器编排系统）。当前机器仅有 Docker Desktop 的 WSL 发行版，不将其用作本服务环境。

自动化验证：258 项测试，255 项通过、3 项按环境条件跳过，详见[测试报告](testing/pptagent-report-2026-10-23.zh-CN.md)。

## 1. 复用什么，暂未做什么

DSH（DeepSeek 智能体执行框架）继续管理模型、上下文、技能与工作流；它编写 HTML（超文本标记语言）/CSS（层叠样式表）幻灯片，再调用 `presentation.export`（演示文稿导出）工具。平台不另造智能体循环，也不把上游命令行执行权限交给用户。

本轮适配现行工具链，不是旧版独立应用。固定上游提交 `833cda553b343be0e486a93b0b57cac962cdd566`：

- [官方仓库及许可证](https://github.com/icip-cas/PPTAgent/tree/833cda553b343be0e486a93b0b57cac962cdd566)。
- [官方安装与能力说明](https://github.com/icip-cas/PPTAgent/blob/833cda553b343be0e486a93b0b57cac962cdd566/skills/pptagent/README.md)。
- [实际调用的核心实现](https://github.com/icip-cas/PPTAgent/blob/833cda553b343be0e486a93b0b57cac962cdd566/skills/pptagent/scripts/pptagent_runtime/core.py)：渲染源文件、构建、检查源文件对应关系与文件结构。

输出仅为 **PPTX（可编辑演示文稿文件）草稿**。使用上游 `best-effort`（尽力交付）模式，不伪造视觉审核记录。`quality=unreviewed-draft` 与 `PRESENTATION_NOT_VISUALLY_REVIEWED` 标识未审核。模型需先确认用户接受草稿；参数 `acceptUnreviewedDraft=true` 只是工具协议声明，不等同于独立人工审批记录。

未接入：视觉模型审核及返修、图片/外部素材、PDF（便携文档格式）转换、已有演示文稿改版、上游全部命令、正式交付验收。转换服务不持有模型密钥、不调用模型；内容创作仍走现有 DSH 用量计量。

## 2. 服务职责

| 项目 | 职责 |
| --- | --- |
| `dsh-agent-runtime-dsh` | 注册原生工具；内部轮询、续取短期能力；模型只调用一次 |
| `dsh-agent-run-control` | 检查运行租约、冻结定义、当前原生工作流步骤是否允许导出 |
| `dsh-agent-workspace` | 读取指定版本；提交任务；结果保存、额度、幂等收据、版本与审计 |
| `dsh-agent-presentation` | 新独立转换服务：短任务队列、隔离进程、上游适配、临时产物；不访问数据库、对象存储或用户身份系统 |
| `dsh-agent-api` | 鉴权下载，以附件返回二进制内容；无公开对象链接 |
| `dsh-agent-web` | 转发会话认证及附件头；项目文件列表展示“下载草稿” |
| `dsh-agent-contracts` | 类型和协议；公开下载与内部执行的 OpenAPI（开放接口描述）文档 |

执行顺序：对话 → DSH 保存每页源文件 → 工作区授权读取 → 独立服务隔离转换 → 工作区再次授权并原子发布元数据 → 鉴权下载。既有文本文件接口仍只接受文本，不开放任意二进制上传。

工具参数示例（UUID，即通用唯一标识符，必须使用工具实际返回值）：

```json
{
  "slides": [{"path":"slides/slide01.html","version":"11111111-1111-4111-8111-111111111111"}],
  "aspectRatio":"16:9",
  "outputPath":"outputs/季度汇报.pptx",
  "expectedVersion":null,
  "acceptUnreviewedDraft":true
}
```

`slides` 是有序、版本固定的源文件列表；`aspectRatio` 是宽高比；`outputPath` 是工作区虚拟路径，不是宿主路径；`expectedVersion=null` 仅新建，覆盖须提供旧版本。每页最多 64 KiB（1024 字节为一单位），最多 20 页。分别读取固定版本，不承诺跨多文件数据库快照，但版本不符即拒绝。

源文件只支持自包含静态布局；文字使用段落/标题元素，背景使用独立容器；不支持脚本、图片、外部字体、链接或资源加载。容许 `<meta charset="utf-8">`。16:9 画布为 1280×720，4:3 为 960×720。

## 3. 安全、容量与一致性

- 开始、查询、最终发布均在线运行授权；模型不能指定租户、用户、工作区、运行或命令。服务之间使用独立 JWT（签名令牌），最长 30 秒。任务绑定工作区、运行、尝试次数和租约；工作流步骤未授权时仍拒绝；收据重放也需有效授权。
- 默认只绑定本机回环地址。Linux 下使用 bubblewrap（命名空间隔离工具），只读挂载专用无密钥运行时和系统依赖，不挂载 Windows 磁盘、用户主目录、平台项目或其他任务；任务无网络，只有一个预创建输出文件可写回宿主。
- 工作目录和临时目录各限制 256 MiB；超时/取消终止进程组。部署单元另限制整组内存 2 GiB、处理器配额 200%、任务数 256。这是本地转换保护，不是模型上下文限制。
- HTML 检查只缩小输入面，不代替操作系统隔离。不得因 WSL 命名空间或 AppArmor（应用访问控制）报错而关闭全局安全策略，禁止增加未隔离宿主执行回退。
- 同时转换 1 项，最多保留 8 项任务（含完成待回收任务），满载拒绝。一个运行租约同时最多一项未完成转换。含排队最多 180 秒；30 秒无有效轮询取消；执行器每 2 秒查询，190 秒总保护仍受原运行截止时间约束。
- 完成结果暂留 5 分钟。任务状态不持久化，进程重启后未发布任务丢失；不是持久任务系统，不宣称支持一万并发转换。多实例需按任务固定路由，当前配置只有一个实例。
- PPTX 最大 8 MiB；检查包结构、页数/尺寸、重复/异常条目、解压总量，拒绝宏、嵌入对象、外部关联。不提供文件内容的绝对安全保证。
- 复用不可变对象、预留额度、版本比较和事务发布。工作区默认总量仍为 16 MiB，暂存额度调整为 16 MiB；文本单文件仍为 64 KiB。
- `workspace.presentation_exports`（导出收据表）与文件元数据同事务写入。重复查询不重复写文件；已提交收据不依赖转换服务存活。收据不会恢复后来删除/覆盖的文件；下载仍要求当前路径和版本匹配。
- 上传失败或最终授权失败保留不可见暂存对象，沿用一小时后垃圾回收。取消与跨服务提交不是原子事务：最终授权之后发生的取消可能晚于在途提交。
- 开始任务的网络结果不确定时不自动再创建；缺少任务编号时核对工作区文件。无轮询任务到期取消。导出失败不自动重跑对话或覆盖产物。
- 状态、下载及二进制内容不进入 Redis（共享缓存）/本地缓存；文件列表沿用工作区分域失效。请求及转换耗时接入已有可观测组件，不记录正文、模型密钥或原始子进程输出。

## 4. WSL 非 Docker 部署准备

**以下是后续操作说明，本轮没有执行。** 安装并初始化独立 Ubuntu 24.04，启用 systemd（系统服务管理器），配置 Node.js 24+（JavaScript 运行环境），确认 `/usr/bin/node` 是该版本。不要复用 Windows 的 `node_modules`（依赖目录）。在 Linux 文件系统准备项目副本 `/srv/dsh-agent`，排除 `.env`、`.local`、`.git`、Windows 依赖和日志。

管理员安装系统与转换依赖：

```bash
sudo apt-get update
sudo apt-get install python3.12-venv git npm bubblewrap libreoffice-impress fonts-noto-cjk
cd /srv/dsh-agent
sudo bash dsh-agent-presentation/scripts/setup-runtime.sh
sudo /opt/dsh-pptagent-833cda553b34/venv/bin/python -m playwright install-deps chromium
npm ci --ignore-scripts
npm run build
```

安装器仅准备专用 `/opt/dsh-pptagent-833cda553b34`，拒绝覆盖已有目录。不调用上游宿主注册脚本，不修改客户端配置。Python（编程语言）直接依赖按上游要求安装，间接依赖未完全锁定；保留解析清单和 Node 锁文件，升级必须重新验收。构建临时检出目录保留供诊断，不做宽泛删除。

创建无登录账号 `dsh-presentation`，建立 `/var/lib/dsh-presentation/jobs` 并授予该账号读写；代码与 `/opt` 运行时归管理员所有，服务账号不可修改。将 `dsh-agent-presentation/deploy/dsh-presentation.service` 安装到系统服务目录。

在仅管理员可读的 `/etc/dsh-presentation.env` 中填写：

```dotenv
HOST=127.0.0.1
PORT=8093
PPTAGENT_RUNTIME=/opt/dsh-pptagent-833cda553b34
WORKSPACE_PRESENTATION_SECRET=独立随机密钥至少32字节
OBS_ENABLED=true
OBS_SERVICE_NAME=dsh-agent-presentation
```

不能传入模型、数据库或 S3（对象存储兼容接口）凭据。服务单元将诊断交给系统日志；分布式追踪导出另按已有可观测配置设置。应用 `ready`（就绪）只检查依赖文件与运行时权限，不能代替沙箱测试。

以服务账号做真实转换冒烟测试，再启动：

```bash
sudo -u dsh-presentation env PPTAGENT_LIVE_TEST=true PPTAGENT_RUNTIME=/opt/dsh-pptagent-833cda553b34 node --import tsx --test --test-name-pattern='真实 Linux 渲染' tests/presentation.test.ts
sudo systemctl daemon-reload
sudo systemctl enable --now dsh-presentation
```

测试不调用付费模型，但实际使用 Chromium（浏览器内核）；通过不等于视觉审核。命名空间、浏览器依赖及字体问题需安装后解决。Windows 侧检查 `http://127.0.0.1:8093/health/ready`；WSL 转发不可用时先排查网络，不直接对公网开放。跨主机正式部署需 TLS（传输层加密）及网络访问控制。

## 5. 启用平台

1. 暂停工作区写入/等待运行结束，备份数据库，执行工作区第 4 版增量迁移。新代码就绪检查要求 `004_artifacts.sql`，**不可只重启新构建而跳过迁移**。本轮未迁移真实数据库。
2. Windows 私有 `.local/native/.env` 加入 `PRESENTATION_URL=http://127.0.0.1:8093` 及相同的 `WORKSPACE_PRESENTATION_SECRET`。启动器只将两项交给工作区服务；缺一项拒绝启动，均不配置维持未启用。
3. 重启工作区、运行控制、执行器、聚合接口及网页服务，等待就绪。
4. 用已有 Catalog（定义目录）发布命令发布 `dsh-agent-catalog/definitions/presentation-draft-agent.v1.json`，授权目标租户；先核对模型名和运行预算。不更改现有定义、默认智能体或给所有用户自动增加工具。
5. 网页在个人项目内选择新智能体，例如：“制作3页季度工作汇报，我接受未经过视觉审核的草稿。”完成后在项目共享文件下载。后续会话读取源文件、修改后再导出，覆盖需旧版本。

普通非项目会话也可通过 API（应用程序接口）下载：

```text
GET /api/v1/workspaces/{workspaceId}/download?path=outputs/季度汇报.pptx&version={version}
```

须当前用户认证，网页代理沿用 Cookie（会话凭证）。外用户/外租户和旧版本返回 404；产物不可用文本读取接口访问。第一版网页只在项目文件列表增加入口，未新增演示文稿编辑器或所有会话的附件面板。

## 6. 故障与后续验收

用系统日志及请求追踪中的 `jobId`（任务编号）/`runId`（运行编号）关联诊断。未配置、转换失败或连接不可用会让工具失败并终止当前执行，源文件保留，不伪造成功。外部只返回受控错误，不泄漏原始输出。

后续验收包括：WSL 隔离、真实 PPTX 在办公软件打开与人工排版检查、真实模型对话、取消时子进程清理、崩溃残留清理和并发资源压力。强制结束服务可能遗留专用任务目录，应停机并核验目标后清理。视觉审核需另接图像模型、审核证据、返修循环和计费；当前草稿模式不是完整视觉审查版 PPTAgent。
