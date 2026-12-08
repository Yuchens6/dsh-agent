import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SessionFilePage, Session } from "@dsh-agent/contracts";
import { WorkspaceRepository } from "../dsh-agent-workspace/src/repository.js";
import { createWorkspaceApp } from "../dsh-agent-workspace/src/app.js";
import { serviceVerifier } from "../dsh-agent-workspace/src/auth.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { ApiError, serviceClient } from "../dsh-agent-api/src/chat-client.js";
import { backfillSessionFiles } from "../dsh-agent-workspace/src/session-files-backfill.js";
import { serviceDatabase, MemoryBlobs, serviceSecrets } from "./workspace-catalog-helpers.js";
import { alice,bob,otherTenant } from "./helpers.js";

test("会话文件树：跨会话关联、同名去重、分页、删除与共享更新",async t=>{
  const {db,pg}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const blobs=new MemoryBlobs(),repo=new WorkspaceRepository(db,blobs),{id}=await repo.ensure(alice,randomUUID());
  const a={sessionId:randomUUID(),runId:randomUUID(),attempt:1},b={sessionId:randomUUID(),runId:randomUUID(),attempt:1};
  const first=await repo.write(alice,id,{path:"报告/a.md",content:"one",expectedVersion:null},undefined,a);
  const second=await repo.write(alice,id,{path:first.path,content:"two",expectedVersion:first.version},undefined,{...a,runId:randomUUID()});
  assert.equal((await repo.sessionFiles(alice,id,a.sessionId,{limit:20})).items.length,1);
  const third=await repo.write(alice,id,{path:first.path,content:"other session",expectedVersion:second.version},undefined,b);
  await repo.write(alice,id,{path:"b.txt",content:"a",expectedVersion:null},undefined,a);
  await repo.write(alice,id,{path:"only-b.txt",content:"b",expectedVersion:null},undefined,b);
  const page=SessionFilePage.parse(await repo.sessionFiles(alice,id,a.sessionId,{limit:1}));
  assert.equal(page.items[0]!.path,"b.txt");assert.equal(page.nextCursor,"b.txt");
  const next=await repo.sessionFiles(alice,id,a.sessionId,{limit:1,after:page.nextCursor!});
  assert.equal(next.items[0]!.state,"changed");assert.equal(next.items[0]!.current!.version,third.version);
  assert.equal(next.items[0]!.lastVersion,second.version);assert.equal(next.nextCursor,null);
  assert.equal((await repo.sessionFiles(alice,id,b.sessionId,{limit:20})).items.length,2);
  assert.equal((await repo.sessionFiles(alice,id,randomUUID(),{limit:20})).items.length,0);
  await repo.delete(alice,id,first.path,third.version);
  assert.equal((await repo.sessionFiles(alice,id,a.sessionId,{limit:20})).items[1]!.state,"deleted");
  assert.equal((await repo.sessionFiles(alice,id,b.sessionId,{limit:20})).items[1]!.current,null);
  for(const actor of [bob,otherTenant])await assert.rejects(repo.sessionFiles(actor,id,a.sessionId,{limit:20}),/NOT_FOUND/);
  // Association failure must roll back both file publication and history.
  await assert.rejects(repo.write(alice,id,{path:"bad.txt",content:"bad",expectedVersion:null},undefined,{...a,sessionId:"invalid"}));
  await assert.rejects(repo.read(alice,id,"bad.txt"),/NOT_FOUND/);
  blobs.failPut=true;
  await assert.rejects(repo.write(alice,id,{path:"failed.txt",content:"bad",expectedVersion:null},undefined,a));
  assert.equal((await repo.sessionFiles(alice,id,a.sessionId,{limit:20})).items.length,2);
});

test("会话文件树 API：先鉴权会话、固定工作区、拒绝伪造参数",async t=>{
  const {db,pg}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const repo=new WorkspaceRepository(db,new MemoryBlobs()),owned=await repo.ensure(alice),sessionId=randomUUID();
  await repo.write(alice,owned.id,{path:"folder/a.txt",content:"hello",expectedVersion:null},undefined,{sessionId,runId:randomUUID(),attempt:1});
  const workspace=createWorkspaceApp({repository:repo,authenticate:serviceVerifier({api:serviceSecrets.apiWorkspace,chat:serviceSecrets.chatWorkspace}),ready:async()=>{}});
  t.after(()=>workspace.close());const address=await workspace.listen({host:"127.0.0.1",port:0});
  const session=Session.parse({id:sessionId,title:"test",agentDefinitionId:"a",agentDefinitionVersion:1,workspaceId:owned.id,createdAt:new Date().toISOString()});
  const api=createApiApp({authenticate:async header=>header==="bob"?bob:alice,workspace:serviceClient(address,serviceSecrets.apiWorkspace,"dsh-agent-workspace"),
    chat:async(ctx,_method,path,schema)=>{if(ctx.actor.uid!==alice.uid || path!=="/sessions/"+sessionId)throw new ApiError(404,"NOT_FOUND");return schema.parse(session);}});
  t.after(()=>api.close());const url=`/api/v1/sessions/${sessionId}/files`;
  const good=await api.inject(url);assert.equal(good.statusCode,200,good.body);assert.equal(good.json().items[0].path,"folder/a.txt");
  assert.equal((await api.inject({url,headers:{authorization:"bob"}})).statusCode,404);
  assert.equal((await api.inject(`/api/v1/sessions/${randomUUID()}/files`)).statusCode,404);
  for(const query of ["workspaceId="+randomUUID(),"sessionId="+randomUUID(),"limit=101","after=../secret"])
    assert.equal((await api.inject(url+"?"+query)).statusCode,400);
  session.workspaceId=null;const empty=await api.inject(url);assert.equal(empty.statusCode,200);assert.equal(empty.json().workspaceId,null);assert.deepEqual(empty.json().items,[]);
});

test("历史文件关联回填：运行归属校验、重复执行、保留新关联",async t=>{
  const w=await serviceDatabase("workspace"),r=await serviceDatabase("run_control");t.after(async()=>{await w.pg.close();await r.pg.close();});
  const repo=new WorkspaceRepository(w.db,new MemoryBlobs()),{id}=await repo.ensure(alice),sessionId=randomUUID(),runId=randomUUID();
  const original=await repo.write(alice,id,{path:"old.txt",content:"old",expectedVersion:null},undefined,{runId,attempt:1});
  await r.db.query("INSERT INTO run_control.runs(id,tenant_id,owner_uid,session_id,message_id,state,trace_id,execution_input) VALUES($1,$2,$3,$4,$5,'failed','test',$6)",
    [runId,alice.tenantId,alice.uid,sessionId,randomUUID(),JSON.stringify({context:{binding:{workspaceId:id}}})]);
  await repo.write(alice,id,{path:"unknown.txt",content:"unknown",expectedVersion:null},undefined,{runId:randomUUID(),attempt:1});
  assert.deepEqual(await backfillSessionFiles(w.db,r.db),{scanned:2,linked:1,skipped:1});
  assert.equal((await repo.sessionFiles(alice,id,sessionId,{limit:20})).items[0]!.lastVersion,original.version);
  assert.equal((await backfillSessionFiles(w.db,r.db)).linked,0);
  const latest=await repo.write(alice,id,{path:"old.txt",content:"new",expectedVersion:original.version},undefined,{runId:randomUUID(),sessionId,attempt:1});
  await backfillSessionFiles(w.db,r.db);
  assert.equal((await repo.sessionFiles(alice,id,sessionId,{limit:20})).items[0]!.lastVersion,latest.version);
  await r.db.query("UPDATE run_control.runs SET owner_uid=$1 WHERE id=$2",[bob.uid,runId]);
  assert.equal((await backfillSessionFiles(w.db,r.db)).linked,0);
});
