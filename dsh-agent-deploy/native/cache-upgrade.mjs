// Cache metadata/trigger upgrade. Business rows are not updated; secrets never appear in reports.
import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { resolve } from "node:path";
import pg from "pg";
import { state } from "./platform.mjs";
import { cacheTables, installCache, cacheSql, scopedCacheSql, withDatabaseCache } from "../../dsh-agent-database/dist/index.js";
const mode=process.argv[2];assert.ok(process.argv.length===3&&["--plan","--apply"].includes(mode),"Usage: cache-upgrade.mjs --plan | --apply");
const env=parseEnv(await readFile(resolve(state,".env"),"utf8"));
const owners={chat:"CHAT",workspace:"WORKSPACE",catalog:"CATALOG",run_control:"RUN_CONTROL",quota:"QUOTA",audit:"AUDIT",knowledge:"KNOWLEDGE"};
const report={checkedAt:new Date().toISOString(),mode,complete:false,services:[]};
const connections=[];
try {
  // Preflight every schema before changing any of them.
  for(const [schema,prefix] of Object.entries(owners)) {
    const url=new URL(env[prefix+"_DATABASE_URL"]);
    assert.ok(["127.0.0.1","localhost","[::1]"].includes(url.hostname),"Local database required");
    const client=new pg.Client({connectionString:url.href,connectionTimeoutMillis:3000,statement_timeout:10000});
    await client.connect();connections.push({schema,client});await client.query("SET lock_timeout='2s'");
    const rows=(await client.query("SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[]) AND c.relkind='r'",[schema,cacheTables[schema]])).rows;
    assert.equal(rows.length,cacheTables[schema].length,"Base schema migration required");
    report.services.push({schema,tables:rows.length,installed:false});
  }
  if(mode==="--apply") {
    for(const {schema,client} of connections) {
      await client.query("BEGIN");
      try {await installCache(client,schema);await client.query("COMMIT");}catch(error){await client.query("ROLLBACK");throw error;}
      report.services.find(item=>item.schema===schema).installed=true;
    }
    // Verify the actual limited online accounts can populate and hit the cache.
    report.readerChecks=[];
    for(const [schema,prefix,table] of [["catalog","CATALOG_READ","tenant_definitions"],["audit","AUDIT_WRITER","records"],["knowledge","KNOWLEDGE_READ","corpora"]]) {
      const reader=new pg.Client({connectionString:env[prefix+"_DATABASE_URL"],connectionTimeoutMillis:3000,statement_timeout:5000});
      try {
        await reader.connect();
        const db=withDatabaseCache({query:(sql,values)=>reader.query(sql,values),transaction:()=>{throw new Error("Read only verification");}},schema);
        const sql=schema==="knowledge" ? scopedCacheSql(["knowledge.corpora"],"SELECT count(*) FROM knowledge.corpora WHERE id=$1",[1]) :
          schema==="audit" ? "SELECT count(*) FROM audit.records WHERE owner_uid=$1" : cacheSql([schema+"."+table],`SELECT count(*) FROM ${schema}.${table}`);
        const values=schema==="catalog"?undefined:["cache-upgrade-probe-"+Date.now()];
        await db.query(sql,values);await db.query(sql,values);assert.equal(db.cacheStats().hits,schema==="audit"?0:1);
        report.readerChecks.push({schema,hit:schema!=="audit",direct:schema==="audit"});
      }finally{await reader.end();}
    }
  }
  report.complete=true;
}catch(error){report.error={code:typeof error?.code==="string"?error.code:"CACHE_UPGRADE_FAILED",message:"Inspect service status; each schema upgrade is transactional and safe to retry"};process.exitCode=1;}
finally{
  await Promise.all(connections.map(({client})=>client.end()));
  await mkdir(resolve(state,"test-reports"),{recursive:true});
  await writeFile(resolve(state,mode==="--apply"?"test-reports/cache-upgrade-latest.json":"test-reports/cache-upgrade-plan.json"),JSON.stringify(report,null,2)+"\n",{mode:0o600});
  console.log(JSON.stringify(report));
}
