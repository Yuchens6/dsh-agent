import {ObjectStore} from "../dsh-agent-run-control/src/objects/store.js";
import { TeachingStore } from "../qinghe-design/src/index.js";
import { MemoryStore } from "../dsh-agent-memory/src/store.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { sessionStore, sessionHash, type Database } from "../dsh-agent-web/src/sessions.js";
import { QuotaRepository, ServiceError } from "../dsh-agent-quota/src/repository.js";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";

test("P2-A isolated PostgreSQL session reads, delivery and tenant admission", { timeout: 60000 }, async t => {
  const connectionString = process.env.PG_INTEGRATION_DATABASE_URL;
  if (!connectionString || new URL(connectionString).username !== "bench") throw new Error("Use test:load:p2a");
  const pool = new pg.Pool({ connectionString, max: 32, statement_timeout: 10000, connectionTimeoutMillis: 5000 });
  t.after(() => pool.end());
  let queries = 0;
  const db: Database = {
    query: (sql, params) => { queries++; return pool.query(sql, params); },
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work({ query: (sql, params) => { queries++; return client.query(sql, params); } });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    },
  };
  for (const name of ["web", "chat", "quota"]) {
    await pool.query("CREATE SCHEMA " + name);
    const path = new URL("../dsh-agent-" + name + "/migrations/", import.meta.url);
    for (const file of (await readdir(path)).filter(f => f.endsWith(".sql")).sort()) {
      await pool.query(await readFile(new URL(file, path), "utf8"));
    }
  }
  const sessions = sessionStore(db, "ab".repeat(32));
  const ids = Array.from({ length: 128 }, () => sessionHash(randomUUID()));
  const now = Date.now();
  await Promise.all(ids.map(id => sessions.create(id, {
    csrf: id, seenAt: now, expiresAt: now+3600000, clientId: "test",
    tokens: { subject: id, access: "a".repeat(1024), refresh: "r".repeat(512), accessUntil: now+300000, refreshUntil: now+3600000 },
  })));
  async function measure(name: string, run: (id: string) => Promise<void>) {
    const durations: number[] = [];
    queries = 0;
    const start = performance.now();
    for (let round=0; round<10; round++) {
      await Promise.all(ids.map(async id => {
        const begin = performance.now();
        await run(id);
        durations.push(performance.now()-begin);
      }));
    }
    const elapsed = performance.now()-start;
    durations.sort((a,b) => a-b);
    t.diagnostic(JSON.stringify({name, requests: durations.length, sqlExcludingBeginCommit: queries,
      perSecond: Math.round(durations.length*1000/elapsed), p99Ms: +durations[Math.ceil(durations.length*.99)-1]!.toFixed(2)}));
    return queries;
  }
  const oldQueries = await measure("lock-and-save", id => sessions.locked(id, async (s, save) => {
    assert.equal(s?.csrf, id);
    s.seenAt = Date.now();
    await save(s);
  }));
  const newQueries = await measure("batch-read", async id => { assert.equal((await sessions.read(id))?.csrf, id); });
  assert.equal(oldQueries, 2560);
  assert.equal(newQueries, 10);

  const actor = { uid: "alice", tenantId: "company", roles: ["user"] };
  const chat = new ChatRepository(db, async () => ({
    workspaceId: "01960000-0000-7000-8000-000000000001", agentDefinitionId: "document-agent", agentDefinitionVersion: 1,
  }));
  const session = await chat.create(actor, "P2-A", randomUUID(), "test");
  await chat.send(actor, session.id, "first", randomUUID(), "test");
  const sent: string[] = [];
  queries = 0;
  assert.equal(await chat.publishBatch(async (_, event) => { sent.push(event.eventId); }), 3);
  assert.equal(queries, 2);
  assert.equal(new Set(sent).size, 3);
  await chat.send(actor, session.id, "second", randomUUID(), "test");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const publishing = chat.publishBatch(async () => { entered.resolve(); await release.promise; });
  await Promise.race([entered.promise, publishing]);
  try {
    await chat.send(actor, session.id, "third", randomUUID(), "test");
    assert.equal(await chat.publishBatch(async () => assert.fail("session overtaken")), 0);
  } finally { release.resolve(); await publishing; }
  assert.equal(await chat.publishBatch(async () => {}), 2);
  t.diagnostic("Outbox: 3 events in 2 statements, same-session send succeeded while broker was paused");

  const request = (uid: string, tenantId = "company") => ({
    runId: randomUUID(), actor: { ...actor, uid, tenantId }, deadlineAt: new Date(Date.now()+60000).toISOString(),
    outputTokenBudget: 100,
  });
  const quota = new QuotaRepository(db, {
    userActive: 2, tenantActive: 10, userDailyOutputTokens: 5000, tenantDailyOutputTokens: 700,
  });
  const duplicate = request("same", "duplicate");
  await Promise.all(Array.from({ length: 20 }, () => quota.reserve(duplicate)));
  const outcomes = await Promise.allSettled(Array.from({ length: 64 }, (_,i) => quota.reserve(request("u-"+i))));
  for (const result of outcomes) if (result.status === "rejected") {
    assert.ok(result.reason instanceof ServiceError && result.reason.code === "QUOTA_EXCEEDED", String(result.reason));
  }
  assert.equal(outcomes.filter(r => r.status === "fulfilled").length, 7);
  const counters = (await pool.query("SELECT tenant_id,sum(reserved_tokens)::int AS total FROM quota.user_daily_totals GROUP BY tenant_id ORDER BY tenant_id")).rows;
  assert.deepEqual(counters, [{ tenant_id: "company", total: 700 }, { tenant_id: "duplicate", total: 100 }]);

  // Block only one user's budget update; a different user must finish before
  // releasing this lock, proving that the tenant lock isn't held here.
  const blocker = await pool.connect();
  const blocked = request("same", "duplicate");
  let queued: Promise<unknown> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM quota.user_daily_totals WHERE owner_uid='same' FOR UPDATE");
    queued = quota.reserve(blocked);
    const deadline = Date.now()+3000;
    while (!(await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'INSERT INTO quota.user_daily_totals%'")).rows.length) {
      if (Date.now() >= deadline) throw new Error("No quota lock waiter");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await quota.reserve(request("other", "duplicate"));
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    await queued;
  }
  t.diagnostic("Quota: 64 contenders, 7 admitted, 20 replays charged once; blocked user did not block peer");
});

test("原生 PostgreSQL 记忆表强制行级安全，应用角色无法越权且连接重用后身份清除", async () => {
  const connectionString = process.env.PG_INTEGRATION_DATABASE_URL;
  if (!connectionString || new URL(connectionString).username !== "bench") throw new Error("Use test:load:p2a");
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("CREATE ROLE memory_rls_test NOSUPERUSER NOBYPASSRLS");
    await client.query("CREATE SCHEMA IF NOT EXISTS run_control; CREATE TABLE IF NOT EXISTS run_control.schema_migrations(version integer PRIMARY KEY)");
    if (!(await client.query("SELECT to_regclass('run_control.personal_memories') AS tbl")).rows[0].tbl)
      await client.query(await readFile(new URL("../dsh-agent-run-control/migrations/014_personal_memory.sql",import.meta.url),"utf8"));
    await client.query("GRANT USAGE ON SCHEMA run_control TO memory_rls_test; GRANT SELECT,INSERT,UPDATE,DELETE ON run_control.personal_memories,run_control.memory_settings TO memory_rls_test");
    if (!(await client.query("SELECT to_regclass('run_control.qinghe_designs') AS tbl")).rows[0].tbl)
      await client.query(await readFile(new URL("../dsh-agent-run-control/migrations/015_teaching.sql",import.meta.url),"utf8"));
    await client.query("GRANT SELECT,INSERT,UPDATE,DELETE ON run_control.qinghe_designs,run_control.qinghe_versions TO memory_rls_test");
    if (!(await client.query("SELECT to_regclass('run_control.object_projects') AS tbl")).rows[0].tbl)
      await client.query(await readFile(new URL("../dsh-agent-run-control/migrations/016_project_objects.sql",import.meta.url),"utf8"));
    if (!(await client.query("SELECT version FROM run_control.schema_migrations WHERE version=17")).rowCount)
      await client.query(await readFile(new URL("../dsh-agent-run-control/migrations/017_object_spaces.sql",import.meta.url),"utf8"));
    if (!(await client.query("SELECT version FROM run_control.schema_migrations WHERE version=18")).rowCount)
      await client.query(await readFile(new URL("../dsh-agent-run-control/migrations/018_teaching_resources.sql",import.meta.url),"utf8"));
    if (!(await client.query("SELECT version FROM run_control.schema_migrations WHERE version=19")).rowCount)
      await client.query(await readFile(new URL("../dsh-agent-run-control/migrations/019_teaching_materials.sql",import.meta.url),"utf8"));
    if (!(await client.query("SELECT version FROM run_control.schema_migrations WHERE version=20")).rowCount)
      await client.query(await readFile(new URL("../dsh-agent-run-control/migrations/020_teaching_reliability.sql",import.meta.url),"utf8"));
    await client.query("GRANT SELECT,INSERT,UPDATE,DELETE ON run_control.teaching_materials,run_control.teaching_preferences,run_control.teaching_assets,run_control.teaching_asset_versions TO memory_rls_test");
    await client.query("GRANT SELECT,INSERT,UPDATE,DELETE ON run_control.object_projects,run_control.object_entries,run_control.object_history TO memory_rls_test");
    await client.query("SET LOCAL ROLE memory_rls_test");
    const ws=randomUUID();
    const generic=await ObjectStore.open(client,{tenantId:"t",uid:"a"},ws,true);
    const definition={id:"sample",version:1};
    await generic.manage({action:"bind",definition,revision:0},{definition,policy:{schemaVersion:1,objects:[{
      id:"note",label:"note",fields:[],rules:[],approvals:[] }],relations:[]}});
    const created=await generic.manage({action:"draft",revision:1,draft:{kind:"note",title:"hello",links:[],values:{}}});
    assert.equal(created.nodes.length,1);
    assert.equal((await client.query("SELECT * FROM run_control.object_history")).rowCount,2);
    for(const [tenantId,uid,workspace] of [["t","b",ws],["t2","a",ws],["t","a",randomUUID()]] as const){
      await ObjectStore.open(client,{tenantId,uid},workspace,false);
      assert.equal((await client.query("SELECT * FROM run_control.object_projects")).rowCount,0);
      assert.equal((await client.query("SELECT * FROM run_control.object_history")).rowCount,0);
      assert.equal((await client.query("DELETE FROM run_control.object_entries")).rowCount,0);
    }
    const board=await TeachingStore.bind(client,{tenantId:"t",uid:"a"},ws,true);
    await board.manage({action:"class",revision:0,name:"三班",term:"秋季",profile:"本人可见"});
    assert.equal((await client.query("SELECT * FROM run_control.object_history")).rowCount,1);
    for(const [uid,id] of [["b",ws],["a",randomUUID()]] as const){
      await TeachingStore.bind(client,{tenantId:"t",uid},id,false);
      assert.equal((await client.query("SELECT * FROM run_control.object_projects")).rowCount,0);
      assert.equal((await client.query("DELETE FROM run_control.object_history")).rowCount,0);
    }
    const inventory=await TeachingStore.bind(client,{tenantId:"t",uid:"a"},ws,true);
    const scope={subject:"数学",grade:"七年级",edition:"测试版",volume:"上",unit:"一"};
    await inventory.manage({action:"scope",revision:1,scope});
    const entries=Array.from({length:500},(_,i)=>({scope,kind:"textbook" as const,documentId:"教材",version:"1",page:String(i+1),quote:"原文"}));
    await inventory.manage({action:"importMaterials",revision:2,entries});
    const page=await inventory.shelf.list({subject:"数学",page:1});
    assert.equal(page.total,500);
    assert.equal(page.items.length,30);
    const verified=await inventory.manage({action:"reviewMaterials",revision:3,decision:"verify",
      items:page.items.map(({id,revision})=>({id,revision}))});
    assert.equal(verified.state.evidence.length,30);
    const resource=randomUUID();
    await client.query("INSERT INTO run_control.teaching_assets(tenant_id,owner_uid,id,version) VALUES('t','a',$1,1)",[resource]);
    await client.query("INSERT INTO run_control.teaching_asset_versions VALUES('t','a',$1,1,'{}','{}')",[resource]);
    await client.query("INSERT INTO run_control.teaching_preferences VALUES('t','a',$1,1,'teacher','style','{}')",[resource]);
    for(const [tenantId,uid] of [["t","b"],["t2","a"],["t","a"]] as const){
      await TeachingStore.bind(client,{tenantId,uid},randomUUID(),false);
      for(const table of ["teaching_materials","teaching_preferences","teaching_assets","teaching_asset_versions"]){
        const allowed=tenantId==="t" && uid==="a";
        assert.equal((await client.query("SELECT * FROM run_control."+table)).rowCount,allowed?(table==="teaching_materials"?500:1):0);
        if(!allowed)assert.equal((await client.query("DELETE FROM run_control."+table)).rowCount,0);
      }
    }
    const first = await MemoryStore.bind(client,{tenantId:"t",uid:"a"});
    await first.manage({action:"settings",enabled:true,requireApproval:false});
    await first.manage({action:"add",content:"owner-only",key:"test",category:"preference"});
    assert.equal((await client.query("SELECT * FROM run_control.personal_memories")).rowCount,1);
    await MemoryStore.bind(client,{tenantId:"t",uid:"b"});
    assert.equal((await client.query("SELECT * FROM run_control.personal_memories")).rowCount,0);
    assert.equal((await client.query("DELETE FROM run_control.personal_memories")).rowCount,0);
    await assert.rejects(client.query("INSERT INTO run_control.memory_settings(tenant_id,owner_uid) VALUES ('t','a2')"),{code:"42501"});
    await client.query("ROLLBACK");
    assert.equal((await client.query("SELECT nullif(current_setting('dsh.memory_user',true),'') AS uid")).rows[0].uid,null);
  } finally { await client.end(); }
});
