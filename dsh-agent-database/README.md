# dsh-agent-database

数据库缓存基础包，供八个 PostgreSQL 连接入口复用，不运行独立服务。

提供 Redis（共享二级缓存）、选择性有界进程内一级缓存、数据库事务版本触发器、每次读取版本核验、缓存统计和迁移函数。Redis 数据认证加密，超时／故障回源数据库。
普通 SQL 默认直查，声明依赖的只读查询才缓存，事务客户端始终直连。

设计、一致性边界、配置和迁移见[数据库缓存文档](../docs/database-cache.zh-CN.md)。

```powershell
npm run build --workspace @dsh-agent/database
npx tsx --test tests/database-cache.test.ts
npx tsx --test tests/database-redis-cache.test.ts
node dsh-agent-deploy/native/cache-smoke-test.mjs --redis
```
