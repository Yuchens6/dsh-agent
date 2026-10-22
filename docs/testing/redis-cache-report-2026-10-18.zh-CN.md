# Redis 两级缓存测试报告

日期：2026-10-18。范围：共享 Redis（内存数据存储）L2（二级缓存）、选择性进程内 L1（一级缓存）、原生部署配置与现有业务回归。

## 1. 结论

类型检查通过，十三个工作区包构建通过；最终全量回归 **231 项通过、0 失败、0 跳过**，耗时约 43.63 秒。新增两级缓存测试 8 项，原有单级缓存／一致性测试 10 项继续通过。

真实 PostgreSQL（关系型数据库）＋Redis 联测通过 10 组检查，独立临时数据库和测试角色已删除。测试仅使用合成数据，没有修改业务数据、发送邮件或调用模型。Redis 测试键使用随机独立命名空间，最长 1 秒后自动过期，没有执行全库清空。

本机 Redis 已运行于 `127.0.0.1:6379`，密码认证、128 MiB（兆二进制字节）内存上限、关闭持久化；不依赖 Docker（容器引擎）或 Kubernetes（容器编排系统）。使用校验摘要的 redis-windows 社区便携构建 8.10.2，仅作为本地验证环境，不作为官方 Windows（视窗操作系统）发行版承诺。

当前仅 PostgreSQL 与 Redis 在运行。应用服务没有在本次启动；下次启动会加载新构建及缓存配置。

## 2. 自动化检查

| 检查 | 结果与验证内容 |
| --- | --- |
| 跨实例共享与本地命中 | 第二实例通过 Redis 命中；随后热点读取命中本地，不再访问 Redis，但仍查询数据库版本 |
| 缓存策略 | 热点允许 L1；审计等列表默认仅 L2；L1 可独立关闭，总开关关闭后完全直查 |
| 写后读 | 写事务更新版本，旧本地项和旧 Redis 键不再命中；跨实例可见 |
| 延迟加载 | 旧请求晚完成不会以新版本填充；事务内查询不走两层缓存 |
| 数据隔离 | 完整绑定参数区分用户，命名空间区分缓存域，结果副本保留 Date（日期对象）类型 |
| 数据安全 | Redis 中不存明文；密文篡改、错误密钥及跨用户缓存键密文替换触发回源 |
| TTL（存活时间） | 提升到 L1 不延长 L2 剩余时间，过期回源；超大结果跳过 |
| Redis 故障 | 有效本地命中仍需数据库核验；无有效命中则回源，错误可计数 |
| 数据库故障 | 不返回旧缓存，数据库异常向调用方传播 |
| 传输硬超时 | 本机黑洞连接收到 EVAL（执行脚本）命令后不返回，客户端仍能有界超时并断开 |
| 熔断与容量 | 并发上限生效，冷却期不建立连接，结束后重新探测；关闭后拒绝重连 |
| 配置 | 密钥、命名空间、超时、生产 TLS（传输层安全协议）与认证要求校验通过 |

## 3. 真实联测

命令：

```powershell
node dsh-agent-deploy/native/cache-smoke-test.mjs --redis
```

检查包括：真实数据库结果缓存、未提交变更不可见、提交后跨实例失效、回滚、用户参数隔离、4 个并发写入者共 48 次写后读、Redis 跨连接共享、L2 提升 L1、真实字节大小与过期检查、只读角色及 SELECT（查询权限）撤销。

最后一次报告显示：共享缓存实例 `l2_hits=2`、`entries=0`，热点实例 `l1_hits=1`、`l2_hits=2`，两者 `l2_errors=0`。这只是本测试路径的计数，不是生产命中率或性能基准。

机器可读结果位于未提交的 `.local/native/test-reports/redis-cache-smoke-latest.json`。

另外，使用本机配置的真实服务账号逐一构建 Chat（会话）、Workspace（工作区）、Catalog（目录）、Run Control（运行控制）、Quota（配额）、Audit（审计）、Knowledge（知识）数据库适配器，执行 `WHERE false`（恒为空条件）只读探针：**7 个服务均确认第二实例命中 Redis**，没有读取业务行。原生配置检查确认 API（应用接口）和 Web（网页）登录服务不接收 Redis 凭据。

## 4. 复现与边界

```powershell
npm run typecheck
npm run build
npx tsx --test tests/database-cache.test.ts tests/database-redis-cache.test.ts
$env:PYTHON_TEST_BIN='D:\python3.13\python.exe'
$env:NATS_SERVER_BIN='D:\code\dsh\.tools\nats-2.15.0\nats-server-v2.15.0-windows-amd64\nats-server.exe'
npm test
.\dsh-agent-deploy\native\redis-cache.ps1 -Action Test
node dsh-agent-deploy/native/cache-smoke-test.mjs --redis
```

本机 TCP（传输控制协议）和 PostgreSQL 联测需要本地网络权限；受限沙箱阻止连接时不能据此判定业务逻辑失败。

本次没有验证生产 Redis 高可用切换、跨地域网络、集群分片、完整浏览器到模型链路或一万并发容量。每次命中仍查询主数据库版本，表级版本更新仍可能产生写入竞争；一致性边界及运维注意事项见[两级缓存设计](../database-cache.zh-CN.md)。
