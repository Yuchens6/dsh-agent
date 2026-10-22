import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { cacheKey } from "../dsh-agent-database/src/cache-key.js";
import { cacheOptions, cacheSql, scopedCacheSql, installCache, withDatabaseCache, type Database, type SharedCache } from "../dsh-agent-database/src/index.js";

const sql = scopedCacheSql(["workspace.files"], "SELECT * FROM workspace.files WHERE workspace_id=$1 ORDER BY id", [1]);
const aId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", bId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
async function fixture(legacy = false) {
  const pg = new PGlite();
  await pg.exec("CREATE SCHEMA workspace; CREATE TABLE workspace.files(id integer PRIMARY KEY,workspace_id uuid NOT NULL,value text)");
  let checks = 0, loads = 0;
  const raw: Database = { query: (sql, values) => {
    if (sql.includes(".cache_revisions r")) checks++; else loads++;
    return pg.query(sql, values);
  }, transaction: work => pg.transaction(tx => work({query: (sql, values) => tx.query(sql, values)})) };
  await raw.transaction(tx => installCache(tx, "workspace", {legacyTableFences:legacy}));
  const entries = new Map<string,{bytes:Buffer;until:number}>();
  const store: SharedCache = { async get(key) {const value=entries.get(key);return value && value.until>Date.now()?{bytes:value.bytes,ttlMs:value.until-Date.now()}:null;},
    async set(key, bytes, ttlMs) {entries.set(key,{bytes,until:Date.now()+ttlMs});},close() {} };
  const tier={store,namespace:"scopes",encryptionKey:"ab".repeat(32),localTables:["workspace.files"]};
  const a=withDatabaseCache(raw,"workspace",cacheOptions({}),tier), b=withDatabaseCache(raw,"workspace",cacheOptions({}),tier);
  return {pg,raw,a,b,counts:()=>({checks,loads})};
}

test("分域缓存：空范围、跨副本 L2/L1、无关工作区写入不失效、同域写后读", async t => {
  const {pg,raw,a,b,counts}=await fixture();t.after(()=>pg.close());
  await a.query(sql,[aId]); await b.query(sql,[aId]); assert.equal(b.cacheStats().l2_hits,1);
  await raw.query("INSERT INTO workspace.files VALUES(1,$1,'other')",[bId]);
  const before=counts();assert.equal((await b.query(sql,[aId])).rows.length,0);
  assert.equal(b.cacheStats().l1_hits,1);assert.equal(counts().loads,before.loads);assert.equal(counts().checks,before.checks+1);
  await raw.query("INSERT INTO workspace.files VALUES(2,$1,'mine')",[aId]);
  assert.equal((await a.query(sql,[aId])).rows[0]!.value,"mine");
  assert.equal((await b.query(sql,[aId])).rows[0]!.value,"mine");
  assert.equal(b.cacheStats().l2_hits,2);
  await raw.query("UPDATE workspace.files SET value='changed' WHERE id=2");
  assert.equal((await b.query(sql,[aId])).rows[0]!.value,"changed");
});

test("分域缓存：范围迁移、删除重建、TRUNCATE、批量语句及无操作更新", async t => {
  const {pg,raw,a}=await fixture();t.after(()=>pg.close());
  await raw.query("INSERT INTO workspace.files VALUES(1,$1,'one'),(2,$1,'two'),(3,$2,'three')",[aId,bId]);
  assert.equal((await raw.query("SELECT * FROM workspace.cache_scope_revisions")).rows.length,2);
  await a.query(sql,[aId]);await a.query(sql,[bId]);
  await raw.query("UPDATE workspace.files SET workspace_id=$1 WHERE workspace_id=$2",[bId,aId]);
  assert.equal((await a.query(sql,[aId])).rows.length,0);assert.equal((await a.query(sql,[bId])).rows.length,3);
  const hits=a.cacheStats().hits;
  await raw.query("UPDATE workspace.files SET value='unused' WHERE id=-1");await a.query(sql,[bId]);assert.equal(a.cacheStats().hits,hits+1);
  await raw.query("DELETE FROM workspace.files WHERE workspace_id=$1",[bId]);
  assert.equal((await a.query(sql,[bId])).rows.length,0);
  await raw.query("INSERT INTO workspace.files VALUES(1,$1,'reborn') ON CONFLICT(id) DO UPDATE SET value=EXCLUDED.value",[bId]);
  assert.equal((await a.query(sql,[bId])).rows[0]!.value,"reborn");
  await raw.query("TRUNCATE workspace.files");assert.equal((await a.query(sql,[bId])).rows.length,0);
});

test("分域缓存：回滚、延迟填充与 UUID 大小写不破坏一致性", async t => {
  const {pg,raw,a,b}=await fixture();t.after(()=>pg.close());
  await raw.query("INSERT INTO workspace.files VALUES(1,$1,'before')",[aId]);
  await a.query(sql,[aId.toUpperCase()]);
  await assert.rejects(raw.transaction(async tx=>{await tx.query("UPDATE workspace.files SET value='rollback'");throw new Error("rollback");}),/rollback/);
  assert.equal((await a.query(sql,[aId.toUpperCase()])).rows[0]!.value,"before");assert.equal(a.cacheStats().hits,1);
  let enter!:()=>void,release!:()=>void;
  const ready=new Promise<void>(r=>{enter=r;}), gate=new Promise<void>(r=>{release=r;});
  const delayed=a.cached!(["workspace.files"],"delay",async()=>{const result=await raw.query("SELECT value FROM workspace.files");enter();await gate;return result;},[aId]);
  await ready;await raw.query("UPDATE workspace.files SET value='after'");
  const load=()=>b.cached!(["workspace.files"],"delay",()=>raw.query("SELECT value FROM workspace.files"),[aId]);
  assert.equal((await load()).rows[0]!.value,"after");release();assert.equal((await delayed).rows[0]!.value,"before");
  assert.equal((await load()).rows[0]!.value,"after");
  assert.equal((await a.query(sql,[aId.toUpperCase()])).rows[0]!.value,"after");
});

test("分域缓存：旧迁移/旧客户端与缺失触发器安全直查，迁移重复执行", async t => {
  const {pg,raw,a}=await fixture(true);t.after(()=>pg.close());
  await a.query(sql,[aId]);await a.query(sql,[aId]);assert.equal(a.cacheStats().hits,0);
  await raw.transaction(tx=>installCache(tx,"workspace"));await a.query(sql,[aId]);await a.query(sql,[aId]);assert.equal(a.cacheStats().hits,1);
  const legacy=cacheSql(["workspace.files"],"SELECT * FROM workspace.files WHERE workspace_id=$1");
  const misses=a.cacheStats().misses;await a.query(legacy,[aId]);await a.query(legacy,[aId]);assert.equal(a.cacheStats().misses,misses);
  await raw.query("ALTER TABLE workspace.files DISABLE TRIGGER dsh_cache_scope_insert");
  await raw.query("INSERT INTO workspace.files VALUES(1,$1,'new')",[aId]);
  assert.equal((await a.query(sql,[aId])).rows[0]!.value,"new");assert.equal(a.cacheStats().hits,1);
  await raw.transaction(tx=>installCache(tx,"workspace"));await a.query(sql,[aId]);await a.query(sql,[aId]);assert.equal(a.cacheStats().hits,2);
});

test("分域缓存：租户与用户组成复合范围，直接查询不做版本检查", async t => {
  const pg=new PGlite();t.after(()=>pg.close());
  await pg.exec("CREATE SCHEMA quota;CREATE TABLE quota.model_calls(id integer PRIMARY KEY,tenant_id text,owner_uid text,value integer);CREATE TABLE quota.points_ledger(id integer)");
  const raw:Database={query:(sql,values)=>pg.query(sql,values),transaction:work=>pg.transaction(tx=>work({query:(sql,values)=>tx.query(sql,values)}))};
  await raw.transaction(tx=>installCache(tx,"quota"));const db=withDatabaseCache(raw,"quota");
  const query=scopedCacheSql(["quota.model_calls"],"SELECT sum(value) AS total FROM quota.model_calls WHERE tenant_id=$1 AND owner_uid=$2",[1,2]);
  await db.query(query,["a","same-user"]);await raw.query("INSERT INTO quota.model_calls VALUES(1,'b','same-user',1)");
  await db.query(query,["a","same-user"]);assert.equal(db.cacheStats().hits,1);
  await raw.query("INSERT INTO quota.model_calls VALUES(2,'a','same-user',2)");assert.equal((await db.query(query,["a","same-user"])).rows[0]!.total,2);
  const before=db.cacheStats();await db.query("SELECT * FROM quota.model_calls WHERE id=$1",[2]);assert.equal(db.cacheStats().misses,before.misses);assert.equal(db.cacheStats().bypasses,before.bypasses+1);
  assert.equal((await raw.query("SELECT * FROM pg_trigger WHERE tgrelid='quota.points_ledger'::regclass AND tgname='dsh_cache_revision'")).rows.length,0);
  assert.throws(()=>scopedCacheSql(["quota.model_calls"],"SELECT 1",[1]),/scope/);
  assert.throws(()=>db.query(query,["a",undefined]),/scope/);
});

test("缓存键：相同语义稳定，不混淆类型，拒绝不支持的键", () => {
  assert.equal(cacheKey(["a",1]),cacheKey(Array.from({length:2},(_,i)=>i===0?"a":1)));
  assert.equal(cacheKey({a:1,b:2}),cacheKey({b:2,a:1}));
  const values=[null,undefined,"1",1,1n,new Date(0),"1970-01-01T00:00:00.000Z",Buffer.from("a"),["a"],NaN,"NaN",0,-0];
  assert.equal(new Set(values.map(cacheKey)).size,values.length);
  assert.throws(()=>cacheKey(new Map()));const cyclic:unknown[]=[];cyclic.push(cyclic);assert.throws(()=>cacheKey(cyclic));
});
