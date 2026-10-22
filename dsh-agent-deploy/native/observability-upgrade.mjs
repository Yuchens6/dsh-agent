// Additive local migration. Stop application writers first; never replays user tasks.
import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { resolve } from "node:path";
import pg from "pg";
import { root, state } from "./platform.mjs";
const mode=process.argv[2];
assert.ok(process.argv.length===3 && ["--plan","--apply"].includes(mode),"Usage: observability-upgrade.mjs --plan | --apply");
const env=parseEnv(await readFile(resolve(state,".env"),"utf8"));
const url=new URL(env.RUN_CONTROL_DATABASE_URL);
assert.ok(["127.0.0.1","localhost","[::1]"].includes(url.hostname),"Local database required");
const client=new pg.Client({connectionString:url.href,connectionTimeoutMillis:3000,statement_timeout:10000});
const report={checkedAt:new Date().toISOString(),mode,complete:false};
try{
  await client.connect();await client.query("SET lock_timeout='2s'");
  await client.query("BEGIN");
  try{
    await client.query("SELECT pg_advisory_xact_lock(78411204)");
    report.versionBefore=Number((await client.query("SELECT max(version) AS version FROM run_control.schema_migrations")).rows[0].version);
    assert.ok(report.versionBefore>=7,"Earlier run-control migrations required");
    // Stabilize the row count without exposing any run contents in the report.
    if(mode==="--apply")await client.query("LOCK TABLE run_control.runs IN SHARE ROW EXCLUSIVE MODE");
    report.runsBefore=Number((await client.query("SELECT count(*) AS count FROM run_control.runs")).rows[0].count);
    if(mode==="--apply" && !(await client.query("SELECT version FROM run_control.schema_migrations WHERE version=8")).rows.length)
      await client.query(await readFile(resolve(root,"dsh-agent-run-control/migrations/008_observability.sql"),"utf8"));
    report.versionAfter=Number((await client.query("SELECT max(version) AS version FROM run_control.schema_migrations")).rows[0].version);
    report.runsAfter=Number((await client.query("SELECT count(*) AS count FROM run_control.runs")).rows[0].count);
    assert.equal(report.runsAfter,report.runsBefore);
    if(mode==="--apply"){assert.ok(report.versionAfter>=8);await client.query("SELECT trace_parent FROM run_control.runs LIMIT 0");}
    await client.query("COMMIT");report.complete=true;
  }catch(error){await client.query("ROLLBACK");throw error;}
}catch{report.error="OBSERVABILITY_UPGRADE_FAILED_CHECK_DATABASE_AND_VERSION";process.exitCode=1;}
finally{
  await client.end();await mkdir(resolve(state,"test-reports"),{recursive:true});
  await writeFile(resolve(state,mode==="--apply"?"test-reports/observability-upgrade-latest.json":"test-reports/observability-upgrade-plan.json"),JSON.stringify(report,null,2)+"\n",{mode:0o600});
  console.log(JSON.stringify(report));
}
