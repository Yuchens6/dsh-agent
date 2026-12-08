# PPTAgent（演示文稿工具链）接入

## DSH 插件入口

预设 `presentation-draft-agent` 授权 `presentation.export` 后，执行器用
`ctx.plugin(PptAgentPlugin, { exportSlides })` 加载 `@dsh-agent/ppt/pptagent`。
普通智能体和工作流步骤都按各自获准的工具列表加载。模型调用
`presentation_export`，传入有序的 HTML 源文件路径和版本，得到工作区 PPTX 文件元数据。
宿主实现 `exportSlides(input, signal)`，负责执行授权、任务轮询和发布。
Windows 本机由演示文稿服务调用 PPTAgent 1.1.37 的 HTML 转换器，使用 Edge 或 Chrome 的 Chromium（浏览器内核）沙箱排版。Linux 部署继续使用下文的隔离转换服务。
`@dsh-agent/ppt` 的默认入口提供另一个工具 `presentation_create`，可直接在 Windows 上从结构化页面生成文件。

### Windows 原生部署

在平台根目录运行以下 PowerShell 命令。需要已安装平台依赖、Python 3.12 或更新版本，以及本机 Edge 或 Chrome。安装器校验官方 PPTAgent 和 Playwright（浏览器自动化工具）下载包，仅提取转换所需组件。私有配置写入 `.local/native/pptagent-windows.json`，其中可选的 `browser` 字段可指定浏览器可执行文件的绝对路径。原先配置了独立服务地址与密钥的部署须先选择要启用的后端。

```powershell
python dsh-agent-presentation/scripts/setup-windows.py
npm run build
./dsh-agent-deploy/native/platform.ps1 -Action Start
./dsh-agent-deploy/native/platform.ps1 -Action Restart -Services workspace,runtime-dsh
node dsh-agent-deploy/native/ppt-plugin.mjs --publish --pptagent
```

登录后选择 **PPT 草稿助手**。例如“给本科生做 3 页 KV Cache 课件，16:9，我接受草稿”。智能体写入静态 HTML，按页序导出到当前会话文件树。配置了 `.env.multimodal` 时，Windows 服务将每页截图提交给配置的模型做视觉审核，生成结果按草稿交付。当前接入覆盖 HTML/CSS 排版、可编辑 PPTX 导出与逐页视觉审核，整稿自动返修及导入既有 PPT 改版尚未接入。

Windows 服务默认监听 127.0.0.1:8093，每次转换开启独立浏览器，每页使用临时浏览器上下文。页面通过内存返回，内容安全策略禁用脚本和外部资源，模型无法指定宿主文件路径。Windows 版本的隔离边界是 Chromium 沙箱，转换器本身以服务账号运行。下文有关 bubblewrap（Linux 沙箱工具）的说明仅适用于 Linux。

## 2026-11-26：独立视觉模型配置接入

演示文稿服务已新增 `.env.multimodal`（多模态环境变量文件）加载与逐页视觉审核。以下原始章节记录离线转换初版；其中“转换服务不持有模型密钥、不调用模型”已被本节更新。隔离渲染子进程仍然不持有密钥，也不能访问网络。

- 启动时默认读取平台根目录 `.env.multimodal`，或用 `PPTAGENT_MULTIMODAL_CONFIG` 指定绝对路径。缺少默认文件时维持离线转换；指定文件不存在、文件存在但密钥为空或字段非法时拒绝启动，不静默忽略配置错误。
- 当前接入 `deepseek-official`（DeepSeek 官方供应商）。`deepseek-messages`（DeepSeek 消息协议）的官方 `/anthropic` 地址会转换为 `https://api.deepseek.com/chat/completions`，因为固定版本 PPTAgent 的 `visual.review_images`（图片审核函数）原生使用 Chat Completions（聊天补全协议）。模型名和密钥使用文件中的值。
- 每页 HTML（超文本标记语言）截图交给上游原生审核函数，复用其提示词、图片编码、结果解析和 `core.record_slide_review`（审核证据记录函数）。原生请求正文通过进程管道传给父服务；父服务固定目标地址、设置实际模型名称并添加认证头。子进程不能提供网络地址或认证头。
- 保持无网络渲染沙箱。父服务取消任务或结束子进程时同步取消模型请求；同一任务最多逐页请求一次，不自动重试。沿用任务整体 180 秒截止时间，多页审核可能触发超时，尚未增加独立审核队列。
- 密钥不进入 HTML、任务 JSON（数据交换格式）、命令行、子进程环境或审核响应；错误只记录固定描述，不回显供应商错误正文。
- 逐页模型结论写入上游临时审核状态。没有自动返修、最终 PPTX（演示文稿文件）的整体视觉审核及持久审核报告展示，交付仍为 `unreviewed-draft`（未完成完整审核的草稿）。视觉 API（应用程序接口）费用由模型账户承担，尚未接入平台积分扣费与逐调用用量账本。

本机已验证配置文件能够加载、API Key（接口密钥）存在，未打印密钥。当前 WSL（适用于 Linux 的 Windows 子系统）仍仅有 Docker Desktop 发行版；按先前要求未安装 Ubuntu，也未启动真实渲染服务。

另完成一次真实视觉 API 调用：使用固定上游提交的原生 `visual.review_images` 和 `visual_settings`（视觉配置解析函数），通过本次新增管道与父服务提交合成图片。调用及原生 JSON（数据交换格式）结论校验成功，模型对合成图片返回 `fail`（视觉质量不通过）；这不是接口失败，也不是 PPT 成品验收。该测试使用模拟幻灯片列表及证据记录接收器，没有运行浏览器渲染、真实 `core.record_slide_review` 或导出 PPTX。结果保存在 `.local/native/test-reports/pptagent-visual-live.json`，密钥和模型原始正文没有写入报告。

配置检查命令（不请求模型）：

```powershell
npm run build --workspace @dsh-agent/presentation
npm run check:multimodal --workspace @dsh-agent/presentation
```

后续在独立 WSL 服务环境部署代码及配置后，仅需重启演示文稿服务加载修改。可设置 `PPTAGENT_MULTIMODAL_CONFIG=/etc/dsh-presentation.multimodal.env`；文件须可被 `dsh-presentation` 服务账号读取且不公开给其他用户。不要将密钥文件复制进 `/opt` 渲染运行时。首次安装使用已更新安装脚本；已有运行时需由管理员更新 `bridge.py` 和 `visual_bridge.py` 并创建 `.visual-broker-v1` 标记，否则开启视觉审核会拒绝启动，避免旧桥接器静默忽略配置。

验证包含 TypeScript（类型化 JavaScript）类型检查、演示文稿构建、配置与审核通道测试及 Python（编程语言）管道测试。真实 Linux（操作系统）渲染测试仍按环境条件跳过，不能视为完整演示文稿端到端验收。

本轮自动检查：Node.js（JavaScript 运行环境）测试 12 项，11 项通过、1 项真实 Linux 渲染跳过；Python 管道测试 1 项通过。命令为 `node --import tsx --test tests/presentation-visual.test.ts tests/presentation.test.ts` 和 `python -B tests/presentation-visual-bridge.test.py`。类型检查与服务构建通过。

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
- PPTX 按实际大小保存。检查包结构、页数/尺寸、重复/异常条目及非媒体条目的解压总量，拒绝宏、嵌入对象、外部关联。不提供文件内容的绝对安全保证。
- 复用不可变对象、预留额度、版本比较和事务发布。工作区总容量及暂存容量由工作区服务的 WORKSPACE_STORAGE_QUOTA_BYTES 指定，默认 16 MiB。Windows 原生部署可在 .local/native/.env 中配置该值并重启 workspace 服务。文本单文件为 64 KiB。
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


## 7. 通用 PPT 助手 v3 的 PPT Master 技能

在网页选择「通用 PPT 助手」v3，新建对话即可使用。现有会话保留创建时绑定的助手版本。示例提问为「给初一学生做两页月相课件，画一张无字插图，根据实际构图安排文字，并保留可编辑的标题与正文。」

助手通过 DSH 原生技能库加载 `ppt-master` 及其版式参考。在同一次运行中，它可调用 `image_generate` 生成主题插图或小图标，用 `image_inspect` 读取图片的确切路径和版本，随后调用 `presentation_create`。视觉模型获得经授权的 JPEG 缩略图，返回主体位置、可用留白和裁切建议。图表、标题、正文可使用原生 PowerPoint 元素。当前审图对象是插图素材；导出后的整页视觉效果仍需在 PowerPoint 中检查。 [PPT Master 上游版式资料](https://github.com/hugohe3/ppt-master/blob/5860bbe22076339160a73f200a0ea02b382fe6ef/skills/ppt-master/references/image-layout-patterns.md)

租户管理员也可以将 [技能包](examples/ppt-master.zip) 上传到其他租户的技能库，并在有生图、看图和创建演示文稿权限的助手中选用。包中包含 MIT 许可证和固定上游版本的单图布局、版式选择及跨页连贯性资料。本集成使用平台已有的可编辑 PPTX 渲染器。Windows 本地部署使用已有的 `.env.qwen-image` 和 `.env.multimodal`；缺少视觉服务时助手可使用独立文本栏并提示审图状态。

已启用 Studio 的本机可以从仓库根目录执行以下命令。发布命令复用同一技能版本，相同内容可重复执行。验收命令会实际调用配置的模型、创建一个会话并下载生成的演示文稿。

```powershell
node dsh-agent-deploy/native/build-skill-example.mjs ppt-master
node dsh-agent-deploy/native/ppt-plugin.mjs --publish
node dsh-agent-deploy/native/ppt-plugin.mjs --live-test
```


## 8. 通用 PPT 助手 v4 的整页设计稿

新建会话时选择「通用 PPT 助手」v4。可直接说「给初中生讲《出师表》，先做完整页设计，再按图还原成可编辑课件」。运行时加载 [整页设计技能](examples/slide-art-direction/SKILL.md) 和配套的 [视觉设计指南](examples/slide-art-direction/references/art-direction.md)。

每页先由 Qwen 按准确文案生成完整页面 PNG，画面包含标题、正文、插画和留白。助手以 `image_inspect` 的 `page-layout` 模式读取各页实际像素，获得相对于原图的坐标、文字层级、颜色和插画边界。整页读图沿用当前运行的截止时间，用户取消也会终止请求。每页写入其参考图路径和版本，再按图创建原生文字、形状、图表。对于复杂插画，`imageRef.sourceCrop` 在工作区读取指定版本，从原 PNG 提取局部像素，作为独立图片放到目标位置。原图保存在会话文件树中，便于对照。

| 字段 | 含义 |
| --- | --- |
| `purpose: "slide-design"` | 请求生图模型绘制整张幻灯片设计稿，默认比例 16:9，支持显式指定 4:3。 |
| `pageReference` | 该页所依照的完整设计稿路径和版本。v4 检查每页有独立、在本轮成功分析过的参考图。 |
| `sourceCrop` | 原图上裁取的矩形，x、y、w、h 为原图宽高百分比；图片元素自身的同名字段描述裁出图层在幻灯片上的位置。 |

生图模型绘制的汉字可能有误，重建使用原始定稿文字。插画保留为图片，可独立移动和缩放。字体度量、换行和复杂纹理会影响还原效果。运行时对源设计稿做视觉分析，整页导出效果可在 PowerPoint 中与原稿并排比较。

其他租户可上传 [slide-art-direction.zip](examples/slide-art-direction.zip)。发布与验收使用上一节的 `ppt-plugin.mjs` 命令，当前默认发布 v4。修改本技能源文件后，使用 `node dsh-agent-deploy/native/build-skill-example.mjs slide-art-direction` 重建相应压缩包。部署时保持已发布的技能版本不可变。
