# dsh-agent-observability（可观测性公共库）

统一的请求计时、指标、调用链传播和脱敏故障诊断。使用 OpenTelemetry（开放遥测标准）及 Prometheus（时序监控系统）客户端，不承担认证、限流或业务编排。

接入顺序：先创建 Fastify（HTTP 服务框架）应用，立即调用 `instrumentHttp`，再注册认证、门禁与路由；否则早期拒绝请求可能漏计。应用配置 `logController: requestLogging()` 防止默认请求日志重复输出原始 URL（统一资源定位地址）。

公共函数：`observed` 包装异步操作；`observedFetch` 包装 HTTP 客户端；`observeDatabase` 包装数据库；`traceparent` 读取当前调用链；`diagnostic` 生成安全诊断；`flushTelemetry` 在退出前刷新日志和跨度。不得把用户正文放入操作名、标签或自定义属性。

环境配置、指标口径、部署与边界详见 [故障定位文档](../docs/observability.zh-CN.md)。
