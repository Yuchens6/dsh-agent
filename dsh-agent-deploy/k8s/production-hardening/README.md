# K8s 生产加固与验收清单

生产完整入口为 `kubectl kustomize dsh-agent-deploy/production`。本目录单独构建仅包含加固资源，避免在子目录引用父目录产生循环依赖。业务指标扩容见 [P1 方案](../../../docs/p1-agent-availability.zh-CN.md)。

本目录作为基础 [`dsh-agent-deploy/k8s`](../kustomization.yaml) 的生产叠加层（Kustomize overlay），提供：

1. **严格 mTLS 与 L7 最小权限授权**（[`mtls-security.yaml`](mtls-security.yaml)）
   - 为每个服务分配独立 `ServiceAccount`（禁止自动挂载 API Server Token）。
   - 开启命名空间级 `PeerAuthentication: STRICT`，强制全部东西向流量使用 SPIFFE 证书双向加密认证。
   - 按调用方 SPIFFE 身份 + HTTP 方法/路径前缀限制 `/internal/v1/*`、`/worker/v1/*`、`/authorization/v1/*`、`/capacity/v1/*`、`/control/v1/*`。
2. **高可用与自动扩缩容**（[`ha-scaling.yaml`](ha-scaling.yaml)）
   - 为 `api`、`chat`、`run-control`、`stream` 配置 `PodDisruptionBudget (minAvailable: 1)` 与 `HorizontalPodAutoscaler`。
3. **PgBouncer 事务连接池**（[`pgbouncer.yaml`](pgbouncer.yaml)）
   - 平台全部锁均为行锁或事务级咨询锁（`pg_advisory_xact_lock`），天然兼容 `pool_mode = transaction`。
   - 连接预算公式：`∑(各服务副本数 × (DB_POOL_MAX + DB_BG_POOL_MAX)) + 迁移预留 < max_client_conn`，后端直连池控制在 PostgreSQL CPU 核数 × 2–4。

## 内部 JWT 零停机密钥轮换 SOP

所有核心服务现已支持 `file:/etc/dsh/keyrings/<edge>.json` 密钥环格式与自动热重载（按文件 mtime 刷新，无需重启 Pod）：

```json
{
  "activeKid": "2026-12-v2",
  "keys": {
    "2026-12-v1": "<至少 32 字节的旧密钥>",
    "2026-12-v2": "<至少 32 字节的新密钥>"
  }
}
```

轮换步骤：
1. **追加新密钥**：向验签侧 K8s Secret 注入 `v2`（同时保留 `v1`），等待 kubelet 同步卷挂载（约 60–90 秒）。
2. **切换签发键**：更新签发侧 Secret 将 `activeKid` 切换为 `v2`；在途 `v1` 令牌在 `maxTokenAge`（30–60 秒）内仍正常通过。
3. **移除旧密钥**：等待至少 2 倍 `maxTokenAge` 后，从两端 Secret 移除 `v1`。

## 原生 PostgreSQL 多连接锁竞争验收

在具备独立临时 PostgreSQL 实例的准生产环境中执行：

```powershell
$env:PG_INTEGRATION_DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:5432/dsh_contention_test"
npx tsx --test tests/pg-contention.integration.test.ts
```

该套件会使用 32 个真实并发数据库连接同时触发槽位领取、跨租户调度、会话续租、心跳和配额预留竞争，验证零死锁、零并发上限穿透与零重复领取。
