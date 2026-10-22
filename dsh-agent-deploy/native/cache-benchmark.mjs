// Isolated, bounded comparison of the CURRENT cache adapter. Never touches business tables.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { parseEnv } from "node:util";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { cpus, totalmem } from "node:os";
import pg from "pg";
import { state } from "./paths.mjs";
import { installCache, cacheSql, scopedCacheSql, withDatabaseCache, cacheOptions, redisCache } from "../../dsh-agent-database/dist/index.js";
assert.deepEqual(process.argv.slice(2),["--run"],"Usage: cache-benchmark.mjs --run");
// Keep instrumentation code paths but exclude logging/export IO equally for every mode.
process.env.OBS_ENABLED="false";delete process.env.OBS_LOG_DIR;delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
const env=parseEnv(await readFile(resolve(state,".env"),"utf8"));
const redisConfig={...JSON.parse(await readFile(resolve(state,"redis-cache.json"),"utf8")),...Object.fromEntries(Object.entries(env).filter(([k])=>k.startsWith("DB_CACHE_")))};
const adminUrl=new URL(env.CHAT_DATABASE_URL), redisUrl=new URL(redisConfig.DB_CACHE_REDIS_URL);
assert.ok(["localhost","127.0.0.1","[::1]"].includes(adminUrl.hostname));assert.equal(redisUrl.hostname,"127.0.0.1");
adminUrl.username="platform_admin";adminUrl.password=env.PG_ROOT_PASSWORD;adminUrl.pathname="/postgres";
const name="dsh_cache_bench_"+randomUUID().replaceAll("-","");
assert.match(name,/^dsh_cache_bench_[a-f0-9]{32}$/);
const admin=new pg.Client({connectionString:adminUrl.href,connectionTimeoutMillis:3000,statement_timeout:10000});
const report={startedAt:new Date().toISOString(),complete:false,cleaned:false,environment:{node:process.version,cpu:cpus()[0]?.model,logicalCpus:cpus().length,memoryGiB:Math.round(totalmem()/1024**3)},configuration:{rows:50000,workspaces:100,poolMax:8,samples:300,rounds:3,concurrency:[1,8],l1TtlMs:2000,l2TtlMs:30000,telemetryExport:false},trials:[],summary:[],invalidation:[]};
let created=false,pool;const caches=[];let salt=0;
const counts={version:0,data:0};
const workloads=[
  {name:"indexed-point",sql:"SELECT id,workspace_id,path,size_bytes FROM workspace.files WHERE id=$1 AND $2::integer>=0",arg:1234},
  {name:"file-list-100",sql:"SELECT id,workspace_id,path,blob_id,size_bytes,updated_at FROM workspace.files WHERE workspace_id=$1 AND $2::integer>=0 ORDER BY path LIMIT 100",arg:1},
  {name:"aggregate-50000",sql:"SELECT workspace_id,count(*)::integer AS files,sum(size_bytes)::text AS bytes FROM workspace.files WHERE size_bytes >= $1 AND $2::integer>=0 GROUP BY workspace_id ORDER BY workspace_id",arg:0},
];
const modes=["direct","l1-hit","l2-hit","l2-miss"];
const observations=new Map();
const delta=(after,before)=>Object.fromEntries(Object.entries(after).map(([key,value])=>[key,value-(before[key]??0)]));
const quantile=(sorted,p)=>sorted[Math.max(0,Math.ceil(sorted.length*p)-1)];
function summarize(times,elapsed){const sorted=[...times].sort((a,b)=>a-b);return {samples:times.length,meanMs:times.reduce((a,b)=>a+b,0)/times.length,p50Ms:quantile(sorted,.5),p95Ms:quantile(sorted,.95),p99Ms:quantile(sorted,.99),throughputOps:times.length/elapsed*1000};}
try{
  await admin.connect();await admin.query(`CREATE DATABASE "${name}"`);created=true;
  const url=new URL(adminUrl);url.pathname="/"+name;
  pool=new pg.Pool({connectionString:url.href,max:8,connectionTimeoutMillis:3000,statement_timeout:10000});
  const raw={query:(sql,values)=>{counts[sql.includes(".cache_revisions r")?"version":"data"]++;return pool.query(sql,values);},transaction:async work=>{
    const client=await pool.connect();try{await client.query("BEGIN");const value=await work(client);await client.query("COMMIT");return value;}catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
  }};
  report.environment.postgres=(await pool.query("SHOW server_version")).rows[0].server_version;
  await pool.query("CREATE SCHEMA workspace; CREATE TABLE workspace.files(id integer PRIMARY KEY,workspace_id integer NOT NULL,path text COLLATE \"C\" NOT NULL,blob_id text NOT NULL,size_bytes integer NOT NULL,updated_at timestamptz NOT NULL); CREATE UNIQUE INDEX files_workspace_path ON workspace.files(workspace_id,path)");
  await pool.query("INSERT INTO workspace.files SELECT g,(g%100), 'docs/'||lpad(g::text,8,'0')||'.md', md5(g::text),100+(g%60000),'2026-01-01'::timestamptz FROM generate_series(1,50000) g");
  await raw.transaction(tx=>installCache(tx,"workspace",{legacyTableFences:true}));await pool.query("ANALYZE workspace.files");
  // Establish all connections before timings; warm PostgreSQL buffers on identical data.
  await Promise.all(Array.from({length:8},()=>pool.query("SELECT 1")));
  const deadline=Date.now()+300000;
  for(const concurrency of [1,8])for(let round=0;round<3;round++)for(const workload of workloads){
    // Rotate mode order across rounds to reduce systematic warm-up/order bias.
    for(const mode of modes.slice(round).concat(modes.slice(0,round))){
      report.current={workload:workload.name,mode,concurrency,round:round+1,phase:"warmup"};
      assert.ok(Date.now()<deadline,"Benchmark time budget exceeded");
      // Serial phases can let idle pool connections close. Warm the complete
      // requested pool BEFORE each trial so connection setup is not charged to
      // whichever mode happens to run first at concurrency 8.
      const connections=await Promise.all(Array.from({length:concurrency},()=>pool.connect()));
      try{await Promise.all(connections.map(client=>client.query("SELECT 1")));}finally{for(const client of connections)client.release();}
      const db=withDatabaseCache(raw,"workspace",cacheOptions({DB_CACHE_ENABLED:String(mode!=="direct"),DB_CACHE_L1_ENABLED:String(mode==="l1-hit")}),mode==="direct"?undefined:{namespace:name+":"+concurrency+":"+round+":"+workload.name+":"+mode,encryptionKey:redisConfig.DB_CACHE_ENCRYPTION_KEY,localTables:["workspace.files"],store:redisCache(redisConfig.DB_CACHE_REDIS_URL)});
      caches.push(db);const sql=cacheSql(["workspace.files"],workload.sql);
      const read=()=>db.query(sql,[workload.arg,mode==="l2-miss"?++salt:0]);
      const expected=(await pool.query(workload.sql,[workload.arg,0])).rows;
      assert.deepEqual((await read()).rows,expected);
      for(let i=0;i<20;i++)await read();
      const before={...counts},statsBefore=db.cacheStats(),times=[];let next=0;
      const start=performance.now();
      await Promise.all(Array.from({length:concurrency},async()=>{while(next++<300){const at=performance.now();const result=await read();times.push(performance.now()-at);assert.equal(result.rows.length,expected.length);}}));
      const elapsed=performance.now()-start,queries=delta(counts,before),stats=delta(db.cacheStats(),statsBefore);
      report.current={...report.current,phase:"verify",queries,stats,warmup:statsBefore,elapsedMs:elapsed};
      assert.equal(times.length,300);assert.equal(stats.errors,0,"Cache/Redis error invalidates comparison");
      // Default TTLs are retained. Record any expiry/misses rather than silently
      // extending TTLs just to force an idealized 100% hit-rate benchmark.
      if(mode==="l2-hit")assert.ok(stats.l2_hits>0,"No shared cache hit");
      if(mode==="l2-miss")assert.equal(stats.misses,300);
      if(mode==="l1-hit")assert.ok(stats.l1_hits>0,"No local cache hit");
      const trial={workload:workload.name,mode,concurrency,round:round+1,...summarize(times,elapsed),queries,cache:{l1Hits:stats.l1_hits,l2Hits:stats.l2_hits,misses:stats.misses,errors:stats.errors},warmup:statsBefore,resultBytes:Buffer.byteLength(JSON.stringify(expected))};
      report.trials.push(trial);
      const key=[workload.name,mode,concurrency].join(":");const group=observations.get(key)??{times:[],elapsed:0,queries:{version:0,data:0},trials:[]};
      group.times.push(...times);group.elapsed+=elapsed;group.queries.version+=queries.version;group.queries.data+=queries.data;group.trials.push(trial);observations.set(key,group);
      db.closeCache();console.log(JSON.stringify({progress:report.trials.length,total:72,workload:workload.name,mode,concurrency,meanMs:+trial.meanMs.toFixed(3)}));
    }
  }
  for(const [key,group] of observations){const [workload,mode,c]=key.split(":");report.summary.push({workload,mode,concurrency:Number(c),...summarize(group.times,group.elapsed),queriesPerRead:{version:group.queries.version/group.times.length,data:group.queries.data/group.times.length},roundMeanMs:group.trials.map(t=>t.meanMs)});}
  // Demonstrate unrelated-owner writes invalidating the entire table, not a tenant key.
  for(const mode of ["direct","l1-hit","l2-hit"]){
    const db=withDatabaseCache(raw,"workspace",cacheOptions({DB_CACHE_ENABLED:String(mode!=="direct"),DB_CACHE_L1_ENABLED:String(mode==="l1-hit")}),mode==="direct"?undefined:{namespace:name+":writes:"+mode,encryptionKey:redisConfig.DB_CACHE_ENCRYPTION_KEY,localTables:["workspace.files"],store:redisCache(redisConfig.DB_CACHE_REDIS_URL)});caches.push(db);
    const sql=cacheSql(["workspace.files"],workloads[1].sql);await db.query(sql,[1,0]);const statsBefore=db.cacheStats(),before={...counts},times=[];
    for(let i=0;i<100;i++){
      await pool.query("UPDATE workspace.files SET size_bytes=size_bytes+1 WHERE id=50000"); // Workspace 0, reading workspace 1.
      const at=performance.now();await db.query(sql,[1,0]);times.push(performance.now()-at);
    }
    const stats=delta(db.cacheStats(),statsBefore);report.invalidation.push({mode,...summarize(times,times.reduce((a,b)=>a+b,0)),queries:delta(counts,before),misses:stats.misses,hits:stats.hits});
    if(mode!=="direct")assert.equal(stats.misses,100);db.closeCache();
  }
  // New deployment policy: unrelated workspace writes must not evict cached lists.
  await raw.transaction(tx=>installCache(tx,"workspace"));
  report.scopedInvalidation=[];
  for(const mode of ["direct","l1-hit","l2-hit"]){
    const db=withDatabaseCache(raw,"workspace",cacheOptions({DB_CACHE_ENABLED:String(mode!=="direct"),DB_CACHE_L1_ENABLED:String(mode==="l1-hit")}),mode==="direct"?undefined:{namespace:name+":scoped:"+mode,encryptionKey:redisConfig.DB_CACHE_ENCRYPTION_KEY,localTables:["workspace.files"],store:redisCache(redisConfig.DB_CACHE_REDIS_URL)});caches.push(db);
    const sql=scopedCacheSql(["workspace.files"],workloads[1].sql,[1]);await db.query(sql,["1",0]);
    const statsBefore=db.cacheStats(),before={...counts},times=[];
    for(let i=0;i<100;i++){
      await pool.query("UPDATE workspace.files SET size_bytes=size_bytes+1 WHERE id=50000");
      const at=performance.now();await db.query(sql,["1",0]);times.push(performance.now()-at);
    }
    const stats=delta(db.cacheStats(),statsBefore);report.scopedInvalidation.push({mode,...summarize(times,times.reduce((a,b)=>a+b,0)),queries:delta(counts,before),misses:stats.misses,hits:stats.hits});
    if(mode!=="direct")assert.equal(stats.hits,100);db.closeCache();
  }
  // Compare the actual prefix predicate shape against the existing composite index.
  await pool.query("UPDATE workspace.files SET path='docs/target/'||id::text WHERE workspace_id=1 AND id<10000");
  await pool.query("ANALYZE workspace.files");
  const prefixOld="SELECT * FROM workspace.files WHERE workspace_id=$1 AND left(path,length($2))=$2 AND ($3::text IS NULL OR path>$3 COLLATE \"C\") ORDER BY path LIMIT $4";
  const prefixNew="SELECT * FROM workspace.files WHERE workspace_id=$1 AND path >= $2 COLLATE \"C\" AND ($5::text IS NULL OR path<$5 COLLATE \"C\") AND ($3::text IS NULL OR path>$3 COLLATE \"C\") ORDER BY path LIMIT $4";
  const args=[1,"docs/target/",null,101];
  assert.deepEqual((await pool.query(prefixOld,args)).rows,(await pool.query(prefixNew,[...args,"docs/target0"])).rows);
  report.prefixPlans={before:(await pool.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) "+prefixOld,args)).rows[0]["QUERY PLAN"],
    after:(await pool.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) "+prefixNew,[...args,"docs/target0"])).rows[0]["QUERY PLAN"]};
  report.complete=true;
}catch(error){report.error={code:typeof error.code==="string"?error.code:"BENCHMARK_FAILED",message:error.code==="ERR_ASSERTION"?error.message:"Isolated comparison failed; credentials and SQL parameters withheld"};process.exitCode=1;}
finally{
  for(const cache of caches)cache.closeCache();await pool?.end();
  if(created)try{assert.match(name,/^dsh_cache_bench_[a-f0-9]{32}$/);await admin.query(`DROP DATABASE "${name}"`);report.cleaned=true;}catch{report.cleanupError="Temporary database retained: "+name;process.exitCode=1;}
  await admin.end();report.finishedAt=new Date().toISOString();
  await mkdir(resolve(state,"test-reports"),{recursive:true});await writeFile(resolve(state,"test-reports/cache-benchmark-optimized-latest.json"),JSON.stringify(report,null,2)+"\n",{mode:0o600});
  console.log(JSON.stringify({complete:report.complete,cleaned:report.cleaned,trials:report.trials.length,error:report.error,cleanupError:report.cleanupError}));
}
