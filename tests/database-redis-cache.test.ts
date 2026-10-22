import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { cacheOptions, cacheSql, databaseCache, localCacheTables, redisCache, withDatabaseCache, type Database, type SharedCache } from "../dsh-agent-database/src/index.js";

const sql = cacheSql(["audit.records"], "SELECT value FROM audit.records WHERE owner_uid=$1");
const key = "ab".repeat(32), options = cacheOptions({});
function fixture() {
  let revision = "v1", loads = 0, checks = 0, value = "original", unavailable = false;
  const db: Database = {
    async query<T extends Record<string, unknown>>(text: string) {
      if (unavailable) throw new Error("Database offline");
      if (text.includes("cache_revisions")) { checks++; return { rows: [{ table_name: "records", revision }] as unknown as T[] }; }
      loads++; return { rows: [{ value, date: new Date(0) }] as unknown as T[] };
    }, transaction: work => work(db),
  };
  const entries = new Map<string, { bytes: Buffer; until: number }>();
  let gets = 0, fail = false;
  const store: SharedCache = {
    async get(id, maxBytes) { gets++; if (fail) throw new Error("Redis offline"); const entry = entries.get(id);
      return entry && entry.until > Date.now() && entry.bytes.length <= maxBytes ? { bytes: Buffer.from(entry.bytes), ttlMs: entry.until - Date.now() } : null; },
    async set(id, bytes, ttlMs) { if (fail) throw new Error("Redis offline"); entries.set(id, { bytes: Buffer.from(bytes), until: Date.now() + ttlMs }); },
    close() {},
  };
  const tier = { store, namespace: "test", encryptionKey: key, localTables: ["audit.records"] };
  return { db, store, entries, tier, snapshot: () => ({ loads, checks, gets }), write: () => { revision += "n"; value = "updated"; },
    failRedis: () => { fail = true; }, failDb: () => { unavailable = true; } };
}

test("两级缓存：跨实例 L2 命中、选择性 L1、版本更新与返回值隔离", async () => {
  const f = fixture(), a = withDatabaseCache(f.db,"audit",options,f.tier), b = withDatabaseCache(f.db,"audit",options,f.tier);
  await a.query(sql,["alice"]); const result = await b.query(sql,["alice"]);
  assert.equal(b.cacheStats().l2_hits,1); assert.equal(f.snapshot().loads,1);
  assert.ok(result.rows[0]!.date instanceof Date); result.rows[0]!.value="mutated";
  const before = f.snapshot(); assert.equal((await b.query(sql,["alice"])).rows[0]!.value,"original");
  assert.equal(f.snapshot().gets,before.gets); assert.equal(f.snapshot().checks,before.checks+1);
  assert.equal(b.cacheStats().l1_hits,1);
  f.write(); assert.equal((await b.query(sql,["alice"])).rows[0]!.value,"updated");
  assert.equal((await a.query(sql,["alice"])).rows[0]!.value,"updated");
  assert.equal(a.cacheStats().l2_hits,1);
  await b.query(sql,["bob"]); assert.equal(f.snapshot().loads,3);
  assert.ok(!localCacheTables.includes("audit.records"));
  const c = withDatabaseCache(f.db,"audit",options,{...f.tier,localTables:[]});
  await c.query(sql,["alice"]); await c.query(sql,["alice"]);
  assert.equal(c.cacheStats().entries,0); assert.equal(c.cacheStats().l2_hits,2);
  a.closeCache(); b.closeCache(); c.closeCache();
});

test("两级缓存：Redis 不保存明文，篡改、密钥错误与命名空间隔离回源", async () => {
  const f = fixture(); const make = (extra={}) => withDatabaseCache(f.db,"audit",options,{...f.tier,localTables:[],...extra});
  await make().query(sql,["alice"]);
  const entry = [...f.entries.values()][0]!;
  assert.ok(!entry.bytes.includes(Buffer.from("original")));
  entry.bytes[28] = entry.bytes[28]! ^ 1;
  const broken = make(); assert.equal((await broken.query(sql,["alice"])).rows[0]!.value,"original"); assert.equal(broken.cacheStats().l2_errors,1);
  const wrong = make({encryptionKey:"cd".repeat(32)}); await wrong.query(sql,["alice"]); assert.equal(wrong.cacheStats().l2_errors,1);
  const isolated = make({namespace:"other"}); await isolated.query(sql,["alice"]); assert.equal(isolated.cacheStats().l2_hits,0);
  assert.equal(f.snapshot().loads,4);
});

test("两级缓存：剩余 TTL 不续期，过期回源和超大结果跳过", async () => {
  const f = fixture(), a = withDatabaseCache(f.db,"audit",options,{...f.tier,localTables:[]});
  await a.query(sql,["alice"]); [...f.entries.values()][0]!.until=Date.now()+60;
  const b = withDatabaseCache(f.db,"audit",options,f.tier); await b.query(sql,["alice"]);
  await delay(80); await b.query(sql,["alice"]);
  assert.equal(b.cacheStats().l2_hits,1); assert.equal(b.cacheStats().misses,1);
  const big = withDatabaseCache(f.db,"audit",{...options,maxEntryBytes:1},f.tier);
  await big.query(sql,["bob"]); assert.equal(big.cacheStats().l2_writes,0); assert.equal(big.cacheStats().entries,0);
});

test("两级缓存：跨用户缓存密文替换被拒绝，本地缓存可独立关闭", async () => {
  const f=fixture(), a=withDatabaseCache(f.db,"audit",{...options,localEnabled:false},f.tier);
  await a.query(sql,["alice"]);await a.query(sql,["bob"]);
  const entries=[...f.entries.values()];entries[1]!.bytes=Buffer.from(entries[0]!.bytes);
  await a.query(sql,["bob"]);assert.equal(a.cacheStats().l2_errors,1);
  await a.query(sql,["bob"]);assert.equal(a.cacheStats().l2_hits,1);assert.equal(a.cacheStats().entries,0);
  const before=f.snapshot(), disabled=withDatabaseCache(f.db,"audit",{...options,enabled:false},f.tier);
  await disabled.query(sql,["alice"]);assert.equal(f.snapshot().gets,before.gets);assert.equal(f.snapshot().checks,before.checks);
});

test("两级缓存：Redis 故障降级，数据库故障不返回旧值，关闭清空本地", async () => {
  const f = fixture(), a = withDatabaseCache(f.db,"audit",options,f.tier);
  await a.query(sql,["alice"]); f.failRedis(); await a.query(sql,["alice"]);
  assert.equal(a.cacheStats().l1_hits,1);
  f.write(); assert.equal((await a.query(sql,["alice"])).rows[0]!.value,"updated"); assert.equal(a.cacheStats().l2_errors,2);
  f.failDb(); await assert.rejects(a.query(sql,["alice"]),/Database offline/);
  a.closeCache(); assert.equal(a.cacheStats().entries,0);
});

test("两级缓存：并发旧加载不能覆盖新版本，原始事务不走 L1/L2", async () => {
  const f = fixture(), a = withDatabaseCache(f.db,"audit",options,f.tier);
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(r=>{release=r;}), ready=new Promise<void>(r=>{started=r;});
  const load = () => f.db.query(sql,["alice"]);
  const slow = a.cached!(["audit.records"],"slow",async()=>{const value=await load();started();await gate;return value;});
  await ready; f.write(); await a.cached!(["audit.records"],"slow",load); release(); await slow;
  assert.equal((await a.cached!(["audit.records"],"slow",load)).rows[0]!.value,"updated");
  assert.equal(a.cacheStats().l2_writes,1);
  const before=f.snapshot(); await a.transaction(tx=>tx.query(sql,["alice"]));
  assert.equal(f.snapshot().gets,before.gets); assert.equal(f.snapshot().loads,before.loads+1);
});

test("Redis 配置：密钥、TLS、namespace 和边界校验，无缓存表不连接", () => {
  const {db}=fixture(), url="postgres://reader:secret@localhost/agent";
  const env = { DB_CACHE_REDIS_URL:"redis://127.0.0.1:6379",DB_CACHE_ENCRYPTION_KEY:key };
  assert.throws(()=>databaseCache(db,"audit",url,{...env,DB_CACHE_ENCRYPTION_KEY:""}),/32-byte/);
  assert.throws(()=>databaseCache(db,"audit",url,{...env,NODE_ENV:"production"}),/authentication/);
  assert.throws(()=>databaseCache(db,"audit",url,{...env,DB_CACHE_REDIS_URL:"redis://user:pass@remote:6379",NODE_ENV:"production"}),/TLS/);
  assert.throws(()=>databaseCache(db,"audit",url,{...env,DB_CACHE_NAMESPACE:"bad:key"}),/NAMESPACE/);
  assert.throws(()=>databaseCache(db,"audit",url,{...env,DB_CACHE_REDIS_TIMEOUT_MS:"9999"}),/TIMEOUT/);
  assert.throws(()=>cacheOptions({DB_CACHE_L1_ENABLED:"yes"}),/L1/);
  databaseCache(db,"web",url,{DB_CACHE_REDIS_URL:"invalid"}).closeCache();
});

test("Redis 传输：黑洞连接硬超时、熔断、并发上限、恢复探测与关闭", async t => {
  let connections=0,received="";
  const sockets=new Set<net.Socket>();
  const server=net.createServer(socket=>{connections++;sockets.add(socket);socket.on("data",bytes=>{received+=bytes.toString();});socket.on("close",()=>sockets.delete(socket));socket.on("error",()=>{});});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  t.after(async()=>{for(const socket of sockets) socket.destroy();await new Promise<void>(r=>server.close(()=>r()));});
  const address=server.address() as net.AddressInfo;
  const store=redisCache(`redis://127.0.0.1:${address.port}`,{timeoutMs:50,retryMs:70,maxInFlight:1});
  t.after(()=>store.close());
  const begin=Date.now(), first=store.get("a",100);
  await assert.rejects(store.get("b",100),/unavailable/); await assert.rejects(first,/unavailable/);
  assert.ok(Date.now()-begin<1000); const count=connections;
  assert.ok(received.includes("EVAL"),"A command already written to a connected socket must time out too");
  await assert.rejects(store.get("a",100),/unavailable/); assert.equal(connections,count);
  await delay(90); await assert.rejects(store.get("a",100),/unavailable/); assert.ok(connections>count);
  store.close(); await assert.rejects(store.get("a",100),/unavailable/);
});
