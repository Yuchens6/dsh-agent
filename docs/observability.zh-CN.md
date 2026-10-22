# 请求耗时、指标监控与故障定位

更新：2026-10-21。实现位于 `dsh-agent-observability`（可观测性公共库），由 11 个应用服务复用，不增加业务编排服务，不改变 DSH 的工作流、上下文及模型重试职责。

## 1. 能看到什么

| 能力 | 实现与查看位置 |
| --- | --- |
| 单条请求耗时 | 每个进入监控钩子的 HTTP（超文本传输协议）请求记录 `durationMs`、状态码、路由模板和关联标识 |
| 跨服务定位 | OpenTelemetry（开放遥测标准）生成 Trace（调用链）与 Span（调用跨度），使用 W3C `traceparent`（调用链父上下文）传递，Jaeger（调用链查询系统）展示 |
| 实时吞吐 | Prometheus（时序监控系统）每 5 秒采集；QPS（每秒请求数）按最近 1 分钟滑动窗口计算 |
| 尾部延迟 | P99（第 99 百分位时延）按直方图估算，可按服务或路由查看 |
| 故障分类 | 结构化日志关联 `traceId`、错误分类、指纹和仓库代码位置，不记录原始异常正文 |
| 智能体执行 | 排队等待、运行、工具执行、模型逻辑调用与首个可见文本的耗时 |

数据库查询、事务、Redis（内存数据存储）读写、显式接入的服务间 HTTP 调用均有操作跨度。服务间请求跨度覆盖响应体读取或取消，而非仅收到响应头。

普通请求的耗时从服务收到请求、进入监控钩子开始，到响应完成或连接断开为止，包含正文接收、认证、排队及处理时间；不包含浏览器到服务器之间的全部网络时间。没有进入应用钩子的 TCP（传输控制协议）握手失败、HTTP 解析失败不在统计范围内。健康检查和监控自身接口主动排除。

## 2. 请求和异步任务如何关联

典型路径：网页入口 → API（应用程序接口）→ 会话服务 → 数据库发件箱 → NATS（消息系统）→ 运行控制 → DSH 执行器 → 工具及模型。

HTTP 响应返回 `x-trace-id`（调用链标识）和 `x-request-id`（请求标识）。网页入口忽略客户端提供的父链路，重新生成根跨度；内部服务接受有效父上下文。追踪标识只是诊断信息，不能用于认证或授权。

会话事件包含可选 `traceparent`，运行控制消费时创建消费跨度，保存到 `run_control.runs.trace_parent`。任务被领取后恢复父上下文，所以任务即使跨进程、跨时间执行，也能关联到提交链路。第 8 版运行控制迁移是新增可空列，历史任务可继续执行，只是没有旧请求的父链路。

现有业务事件中的 UUID（通用唯一标识符）格式 `traceId` 与 OpenTelemetry 的 32 位十六进制 `traceId` 并非同一字段；不要互换。查询 Jaeger 使用响应头或新增日志中的 32 位标识。部分后台审计、支撑票据投递仍可能生成独立根链路，不承诺所有后台活动属于一条完整调用链。

DSH 子进程通过受校验的 IPC（进程间通信）回传有限诊断，父进程记录运行关联。模型跨度统计 DSH 的逻辑模型调用，可能包括其内部重试与退避，不等同于每一次供应商 HTTP 请求。模型报错主要看运行诊断，不能只靠用量完成事件判断模型调用成功。

## 3. QPS、P99 和流式输出口径

| 指标 | 含义 |
| --- | --- |
| `dsh_http_requests_total` | 普通请求完成或中断的累计数量，不包含流式连接 |
| `dsh_http_arrivals_total` | 请求到达数量，包含尚未结束的流式请求 |
| `dsh_http_request_duration_seconds` | 普通请求耗时直方图，单位秒 |
| `dsh_http_response_headers_seconds` | 响应头开始写出的耗时 |
| `dsh_http_stream_duration_seconds` | SSE（服务器发送事件）连接存活时间，单独统计 |
| `dsh_http_in_flight` | 当前在途请求数，包含 SSE |
| `dsh_operation_duration_seconds` | 数据库、缓存、运行、工具、模型逻辑调用等操作耗时 |
| `dsh_model_first_text_seconds` | 模型调用开始至首个可见文本；不把思考内容、工具调用算作首文本 |
| `dsh_agent_queue_wait_seconds` | 任务创建至本次开始执行的等待时间；重试时包含此前等待，依赖机器时钟一致 |
| `dsh_observability_log_dropped` | 本进程因容量或写入失败丢失的日志累计数 |
| `dsh_observability_export_errors` | 本进程调用链导出失败累计数；不能据此精确计算丢失跨度数量 |

SSE 可能持续几分钟，不能把连接寿命当作普通接口 P99。应分别观察消息提交延迟、排队、响应头、模型首文本与运行耗时。一次客户端断开只计一次，在途计数归零；日志采用 499 表示中断，不代表向客户端成功发送了一个 499 响应。

在 Prometheus 查询框中输入：

```promql
# 单个入口服务的完成 QPS，避免把内部扇出调用重复计为用户请求
dsh:http_qps:1m{service="dsh-agent-web"}

# 到达 QPS，包含流式连接
dsh:http_arrivals_qps:1m{service="dsh-agent-web"}

# 服务 P99（秒）
dsh:http_p99_seconds:1m{service="dsh-agent-api"}

# 按路由查看 P99
dsh:http_route_p99_seconds:1m{service="dsh-agent-chat"}

# 模型首文本 P99（秒）
histogram_quantile(0.99, sum by(service,le)(rate(dsh_model_first_text_seconds_bucket[1m])))
```

实时指每 5 秒更新的窗口估算，不是每毫秒刷新；短突发会被 1 分钟窗口平滑。冷启动至少需要两次采样，无样本时 P99 为空或非数字，不能伪装为 0。P99 是桶内插值，单个请求的精确实测耗时应查看日志或跨度。多副本先累加桶再求分位数，不能平均各副本 P99。路由标签只用 `/sessions/:id` 这类模板，不把用户标识、实际路径、运行标识加入指标标签。

## 4. 本机启动与升级（无需容器）

在仓库根目录执行，前提是既有原生部署已配置、PostgreSQL（关系数据库）已启动：

```powershell
npm run build
# 先停止应用写入，预检并应用新增列；重复执行安全
node dsh-agent-deploy/native/observability-upgrade.mjs --plan
node dsh-agent-deploy/native/observability-upgrade.mjs --apply
# 首次安装：校验官方发行包 SHA-256（安全哈希）后解压并启动
powershell -NoProfile -ExecutionPolicy Bypass -File dsh-agent-deploy/native/observability.ps1 Setup
# 之后只需 Start / Status / Test / Stop
powershell -NoProfile -ExecutionPolicy Bypass -File dsh-agent-deploy/native/observability.ps1 Status
```

若首次下载较慢，可先执行 `node dsh-agent-deploy/native/download-monitoring.mjs`，它支持分片续传并验证完整哈希。固定使用 Prometheus 3.15.0 和 Jaeger 2.22.0，不自动追随最新版。

本机地址：Prometheus `http://127.0.0.1:9090`；Jaeger `http://127.0.0.1:16686`；OTLP（开放遥测传输协议）HTTP 接收端 `127.0.0.1:4318`，gRPC（高性能远程调用协议）接收端 `127.0.0.1:4317`。仅监听回环地址。Jaeger 使用 v3 查询端点，健康验证访问 `/api/v3/services`；依据[官方查询接口定义](https://github.com/jaegertracing/jaeger-idl/blob/main/proto/api_v3/query_service.proto)。

该版本[官方初始化代码](https://github.com/jaegertracing/jaeger/blob/v2.22.0/internal/jtracer/jtracer.go)直接创建 gRPC 导出器，设置 `OTEL_TRACES_EXPORTER=none` 不能阻止连接。原生启动脚本因此将其自身传输指向回环 4317，并关闭其自身跨度采样；应用 HTTP 链路上报仍独立工作。

Setup 生成 `.local/native/observability.json` 和各服务凭据文件，继承既有私有目录的 Windows ACL（访问控制列表）。每个应用下次通过 `platform.ps1` 启动时自动加载自身监控配置；不会热修改已经运行的进程。正常平台启动会一起启动监控。`observability.ps1` 单独启动监控，不启动应用或模型。

2026-10-21 已实际安装并验证监控，第 8 版迁移已应用，22 条既有任务保留。此次没有启动整套业务应用，因此应用目标显示离线是预期现象，不代表监控进程失败。启动执行器可能消费之前接受的任务，应按既有平台操作流程启动。

## 5. 配置与日志

| 环境变量 | 含义 |
| --- | --- |
| `OBS_SERVICE_NAME` | 稳定服务名；指标与导出资源使用，不要设为用户标识 |
| `OBS_METRICS_SECRET` | 至少 32 字节的独立指标凭据；缺失时不注册新指标端点 |
| `OBS_LOG_DIR` | 结构化请求与操作日志目录；每个部署实例应使用独立目录 |
| `OBS_ENABLED` | `true` 且无日志目录时输出到标准输出；`false` 关闭新日志写出，不是关闭全部指标和跨度的总开关 |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | 完整调用链上报端点；本机为 `http://127.0.0.1:4318/v1/traces`，非回环要求 HTTPS（加密超文本传输协议） |

新增 `GET /observability/metrics` 要求独立 Bearer（持有者）凭据；原有三个业务积压 `/metrics` 端点及其凭据保持不变。本机新配置只抓取新的全服务请求指标，原有积压抓取需另行合并配置。

日志位于 `.local/native/observability/logs/<service>.jsonl`，JSONL（逐行 JSON）可按 `traceId` 检索。每文件达到约 10 MiB（兆二进制字节）轮转，保留活动文件及 5 个备份。文件写入异步、有界，队列最多 4096 条，单条最多 8192 字节；不能让多个同名服务进程共享一个轮转文件。

错误日志保留固定分类、允许列表内错误码、错误指纹、仓库内源文件位置及可识别状态码，不保留原始异常消息、提示词、模型响应、SQL（结构化查询语言）正文、参数、授权头或 Cookie（浏览器会话标识）。诊断信息因此可能显示 `UNCLASSIFIED`；这不是把异常当成成功。

## 6. 实际排障步骤

1. 从失败响应的 `x-trace-id` 开始；浏览器开发工具可以查看响应头。
2. 在 Jaeger 按该标识查链路，找报错或耗时明显偏大的跨度：数据库、HTTP 下游、排队、工具或模型。
3. 在私有日志目录按同一 `traceId` 找 `http.request`（请求记录）、`operation`（操作记录）、`diagnostic`（故障诊断）。已接受的异步任务还可通过 `runId`（运行标识）找诊断。
4. 用 Prometheus 确认是单个请求问题，还是某路由普遍 P99 升高、错误率升高或在途数积压。先查看目标抓取状态，指标缺失不等于服务无请求。
5. 找不到链路时检查上报地址、导出失败计数、是否为历史任务、是否超过内存保留容量、是否发生进程异常退出。请求记录可能存在而跨度未成功上报。

## 7. 边界与生产要求

当前默认记录所有被接入的请求，不做概率采样；指标也不采样。但跨度批处理队列有界（2048），日志有界，进程崩溃、收集器宕机或持续过载可能丢失诊断数据。导出失败不会主动重跑业务，也不作为业务成功条件；不提供零丢失审计承诺。错误或不可用配置可能阻止启动，运行期导出失败采用尽力而为方式。

本机 Jaeger 使用内存，最多 5000 条调用链，重启丢失；Prometheus 配置保留 7 天或约 512 MiB，实际磁盘还包括日志及预写日志，不能当作严格磁盘配额。生产需持久化链路存储、集中日志采集、访问认证、TLS（传输层安全）、容量预算及备份。全量采集和逐条文件日志的开销需压测，不据本次测试宣称支持 10000 QPS。

提供 `dsh-agent-deploy/monitoring/grafana-dashboard.json` 可导入 Grafana（监控看板），当前没有安装 Grafana。`http-rules.yaml` 提供 P99、错误率和遥测丢失告警，阈值仅为初始模板；未配置 Alertmanager（告警通知管理器），不会自动发邮件。现有 `alerts.yaml` 另含目标和积压告警。

监控接口不对普通租户开放，Jaeger/Prometheus 也不是带租户隔离的用户页面。不要将本机端口直接映射到公网。标准中关于[直方图分位数](https://prometheus.io/docs/practices/histograms/)和[遥测导出](https://opentelemetry.io/docs/languages/js/exporters/)的限制同样适用。

验收结果见[本机可观测性测试报告](testing/observability-report-2026-10-21.zh-CN.md)。
