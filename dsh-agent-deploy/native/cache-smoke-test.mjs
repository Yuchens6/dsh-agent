// Real PostgreSQL, isolated disposable database; never reads business records or calls a model.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { resolve } from "node:path";
import pg from "pg";
import { state } from "./platform.mjs";
import { installCache, cacheSql, scopedCacheSql, withDatabaseCache, databaseCache, cacheOptions, redisCache } from "../../dsh-agent-database/dist/index.js";
import { redisEnvironment } from "./redis-cache.mjs";

const env=parseEnv(await readFile(resolve(state,".env"),"utf8"));
const adminUrl=new URL(env.CHAT_DATABASE_URL);
assert.ok(["127.0.0.1","localhost","[::1]"].includes(adminUrl.hostname),"Local PostgreSQL required");
adminUrl.username="platform_admin"; adminUrl.password=env.PG_ROOT_PASSWORD; adminUrl.pathname="/postgres";
const name="dsh_cache_test_"+randomUUID().replaceAll("-","");
const readerRole=name+"_reader";
assert.match(name,/^dsh_cache_test_[a-f0-9]{32}$/);
const admin=new pg.Client({connectionString:adminUrl.href,connectionTimeoutMillis:5000,statement_timeout:10000});
const report={checkedAt:new Date().toISOString(),complete:false,checks:[],cleaned:false};
const useRedis=process.argv.includes("--redis"), caches=[];
let created=false,roleCreated=false,pool;
try {
  await admin.connect(); await admin.query(`CREATE DATABASE "${name}"`); created=true;
  const url=new URL(adminUrl); url.pathname="/"+name;
  pool=new pg.Pool({connectionString:url.href,max:6,connectionTimeoutMillis:3000,statement_timeout:5000});
  const raw={query:(sql,values)=>pool.query(sql,values),transaction:async work=>{
    const client=await pool.connect();
    try {await client.query("BEGIN");const result=await work(client);await client.query("COMMIT");return result;}
    catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
  }};
  // All eight production adapters/migrations are built separately; exercise the shared fence
  // with real pools and independent service-local caches here.
  await raw.query("CREATE SCHEMA audit; CREATE TABLE audit.records(id integer PRIMARY KEY,owner_uid text,value text)");
  // Exercise the retained legacy table-fence implementation; production audit lists now bypass it.
  await raw.transaction(tx=>installCache(tx,"audit",{legacyTableFences:true}));
  await raw.query("INSERT INTO audit.records VALUES(1,'alice','before'),(2,'bob','private')");
  const a=withDatabaseCache(raw,"audit"),b=withDatabaseCache(raw,"audit");
  const sql=cacheSql(["audit.records"],"SELECT value FROM audit.records WHERE owner_uid=$1 ORDER BY id");
  const read=async(db,actor="alice")=>(await db.query(sql,[actor])).rows[0]?.value;
  await read(a);await read(a);await read(b);await read(b);
  assert.equal(a.cacheStats().hits,1);assert.equal(b.cacheStats().hits,1);report.checks.push("real-pg-result-cache-hit");
  const writer=await pool.connect();
  try {
    await writer.query("BEGIN");await writer.query("UPDATE audit.records SET value='after' WHERE id=1");
    assert.equal(await read(a),"before"); // Uncommitted writes must remain invisible.
    await writer.query("COMMIT");
    assert.equal(await read(a),"after");assert.equal(await read(b),"after");
    report.checks.push("uncommitted-invisible-and-cross-replica-read-after-commit");
    await writer.query("BEGIN");await writer.query("UPDATE audit.records SET value='rollback' WHERE id=1");
    await writer.query("ROLLBACK");assert.equal(await read(a),"after");report.checks.push("rollback-preserves-cache");
  } finally {await writer.query("ROLLBACK");writer.release();}
  assert.equal(await read(a,"bob"),"private");report.checks.push("actor-key-isolation");
  let failures=0;
  await Promise.all(Array.from({length:4},(_,worker)=>(async()=>{
    for(let i=0;i<12;i++) {
      const id=10+worker;
      await raw.query("INSERT INTO audit.records VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET value=EXCLUDED.value",[id,"worker-"+worker,String(i)]);
      if(await read(worker%2?a:b,"worker-"+worker)!==String(i)) failures++;
    }
  })()));
  assert.equal(failures,0);report.checks.push("four-concurrent-writers-48-read-after-write-checks");
  if(useRedis) {
    const config=await redisEnvironment();assert.ok(config,"Configure native Redis first");
    const cacheEnv={...config,DB_CACHE_NAMESPACE:name,DB_CACHE_TTL_MS:"1000"};
    const sharedA=databaseCache(raw,"audit",url.href,cacheEnv), sharedB=databaseCache(raw,"audit",url.href,cacheEnv);
    caches.push(sharedA,sharedB);
    await read(sharedA);await read(sharedB);await read(sharedB);
    assert.equal(sharedA.cacheStats().l2_writes,1);assert.equal(sharedB.cacheStats().l2_hits,2);
    assert.equal(sharedB.cacheStats().entries,0);report.checks.push("real-redis-cross-client-hit-l2-only-policy");
    await raw.query("UPDATE audit.records SET value='redis-updated' WHERE id=1");
    assert.equal(await read(sharedB),"redis-updated");assert.equal(await read(sharedA),"redis-updated");
    assert.equal(sharedA.cacheStats().l2_hits,1);report.checks.push("real-redis-versioned-key-read-after-commit");
    const tier={namespace:name+"_l1",encryptionKey:config.DB_CACHE_ENCRYPTION_KEY,localTables:["audit.records"]};
    const hotA=withDatabaseCache(raw,"audit",cacheOptions({DB_CACHE_TTL_MS:"1000"}),{...tier,store:redisCache(config.DB_CACHE_REDIS_URL)});
    const hotB=withDatabaseCache(raw,"audit",cacheOptions({DB_CACHE_TTL_MS:"1000"}),{...tier,store:redisCache(config.DB_CACHE_REDIS_URL)});
    caches.push(hotA,hotB);await read(hotA);await read(hotB);await read(hotB);
    assert.equal(hotB.cacheStats().l2_hits,1);assert.equal(hotB.cacheStats().l1_hits,1);
    await raw.query("UPDATE audit.records SET value='both-updated' WHERE id=1");
    assert.equal(await read(hotA),"both-updated");assert.equal(await read(hotB),"both-updated");
    report.checks.push("real-redis-l2-promotion-l1-hit-cross-client-invalidation");
    const transport=redisCache(config.DB_CACHE_REDIS_URL);
    try {
      await transport.set(name+":size",Buffer.alloc(128),1000);
      assert.equal(await transport.get(name+":size",64),null);
      assert.equal((await transport.get(name+":size",128)).bytes.length,128);
      await transport.set(name+":expiry",Buffer.from("expire"),20);
      await new Promise(r=>setTimeout(r,40));assert.equal(await transport.get(name+":expiry",100),null);
    }finally{transport.close();}
    report.checks.push("real-redis-binary-size-bound-and-ttl-expiry");
    report.redisStats={shared:sharedB.cacheStats(),hot:hotB.cacheStats()};
  }
  // Production scoped fences: independent transactions must not serialize on a table-wide revision row.
  await raw.query("CREATE SCHEMA workspace;CREATE TABLE workspace.files(id integer PRIMARY KEY,workspace_id uuid NOT NULL,value text)");
  await raw.transaction(tx=>installCache(tx,"workspace"));
  const ownerA=randomUUID(),ownerB=randomUUID();
  await raw.query("INSERT INTO workspace.files VALUES(1,$1,'before'),(2,$2,'other')",[ownerA,ownerB]);
  const config=useRedis?await redisEnvironment():{};
  const scopedA=databaseCache(raw,"workspace",url.href,{...config,DB_CACHE_NAMESPACE:name+"_scope"});
  const scopedB=databaseCache(raw,"workspace",url.href,{...config,DB_CACHE_NAMESPACE:name+"_scope"});caches.push(scopedA,scopedB);
  const scopedSql=scopedCacheSql(["workspace.files"],"SELECT value FROM workspace.files WHERE workspace_id=$1 ORDER BY id",[1]);
  await scopedA.query(scopedSql,[ownerA]);await scopedB.query(scopedSql,[ownerA]);
  if(useRedis)assert.equal(scopedB.cacheStats().l2_hits,1);
  const scopedWriter=await pool.connect();
  try {
    await scopedWriter.query("BEGIN");await scopedWriter.query("UPDATE workspace.files SET value='committed' WHERE workspace_id=$1",[ownerA]);
    // This would block with the old table-wide UPDATE fence. The real pool's timeout bounds the test.
    await raw.query("UPDATE workspace.files SET value='independent' WHERE workspace_id=$1",[ownerB]);
    assert.equal((await scopedB.query(scopedSql,[ownerA])).rows[0].value,"before");
    await scopedWriter.query("COMMIT");
    assert.equal((await scopedB.query(scopedSql,[ownerA])).rows[0].value,"committed");
    report.checks.push("scoped-independent-writers-no-global-lock-and-commit-visibility");
  } finally {await scopedWriter.query("ROLLBACK");scopedWriter.release();}
  const hits=scopedB.cacheStats().hits;
  await raw.query("UPDATE workspace.files SET value='unrelated' WHERE workspace_id=$1",[ownerB]);
  await scopedB.query(scopedSql,[ownerA]);assert.equal(scopedB.cacheStats().hits,hits+1);
  report.checks.push("scoped-unrelated-workspace-write-keeps-hit");
  // Restricted reader gets only SELECT and must still observe trigger-driven invalidation.
  await raw.query(`CREATE ROLE "${readerRole}" NOLOGIN`);roleCreated=true;
  await raw.query(`GRANT USAGE ON SCHEMA audit TO "${readerRole}"; GRANT SELECT ON ALL TABLES IN SCHEMA audit TO "${readerRole}"`);
  await raw.query(`GRANT USAGE ON SCHEMA workspace TO "${readerRole}"; GRANT SELECT ON ALL TABLES IN SCHEMA workspace TO "${readerRole}"`);
  const reader=await pool.connect();
  try {
    await reader.query(`SET ROLE "${readerRole}"`);
    const restricted=withDatabaseCache({query:(sql,values)=>reader.query(sql,values),transaction:()=>{throw new Error("No writes");}},"audit");
    await read(restricted);await read(restricted);assert.equal(restricted.cacheStats().hits,1);
    await raw.query(`REVOKE SELECT ON audit.records FROM "${readerRole}"`);
    await assert.rejects(read(restricted));report.checks.push("reader-role-and-select-revocation");
    const scopedRestricted=withDatabaseCache({query:(sql,values)=>reader.query(sql,values),transaction:()=>{throw new Error("No writes");}},"workspace");
    await scopedRestricted.query(scopedSql,[ownerA]);await scopedRestricted.query(scopedSql,[ownerA]);assert.equal(scopedRestricted.cacheStats().hits,1);
    await raw.query(`REVOKE SELECT ON workspace.files FROM "${readerRole}"`);
    await assert.rejects(scopedRestricted.query(scopedSql,[ownerA]));report.checks.push("scoped-reader-role-and-select-revocation");
  } finally {await reader.query("RESET ROLE");reader.release();}
  await raw.query(`DROP OWNED BY "${readerRole}"; DROP ROLE "${readerRole}"`);roleCreated=false;
  report.stats={first:a.cacheStats(),second:b.cacheStats()};report.complete=true;
} catch(error) { report.error={code:typeof error?.code==="string"?error.code:"CACHE_TEST_FAILED",message:"Isolated cache verification failed; no credentials or business content logged"};process.exitCode=1; }
finally {
  for(const cache of caches) cache.closeCache();
  await pool?.end();
  if(created) {
    try {await admin.query(`DROP DATABASE "${name}"`);report.cleaned=true;} catch {report.cleanupError="Disposable database retained: "+name;process.exitCode=1;}
  }
  if(roleCreated) {
    try {await admin.query(`DROP ROLE "${readerRole}"`);}catch{report.roleCleanupError=readerRole;process.exitCode=1;}
  }
  await admin.end();
  await mkdir(resolve(state,"test-reports"),{recursive:true});
  await writeFile(resolve(state,`test-reports/${useRedis?"redis-":""}cache-smoke-latest.json`),JSON.stringify(report,null,2)+"\n",{mode:0o600});
  console.log(JSON.stringify(report));
}
