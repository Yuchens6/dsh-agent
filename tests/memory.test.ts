import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MemoryPolicy, MemoryOperation, type Principal, type MemoryManage, type MemoryEntry, ExecutionInput } from "@dsh-agent/contracts";
import { MemoryStore } from "../dsh-agent-memory/src/store.js";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { serviceDatabase, definition } from "./workspace-catalog-helpers.js";
import { alice, bob, otherTenant } from "./helpers.js";
import { createRunControlApp } from "../dsh-agent-run-control/src/app.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { serviceClient } from "../dsh-agent-api/src/chat-client.js";
import { jwtVerify } from "jose";

const policy = MemoryPolicy.parse({enabled:true,mode:"strict",categories:[{name:"风格",priority:9}],exclude:["临时"]});
const fact = {action:"save",category:"风格",key:"ppt.style",content:"偏好水墨风",evidence:"喜欢水墨风"} as const;
const settings = {action:"settings",enabled:true,requireApproval:false} as const;
const ref = (e: MemoryEntry) => ({id:e.id,version:e.version});

test("记忆隔离、跨会话召回、策略与本人确认",async t=>{
  const {db,pg}=await serviceDatabase("run_control");
  t.after(()=>pg.close());
  const manage = (actor:Principal,op:MemoryManage) => db.transaction(async tx=>(await MemoryStore.bind(tx,actor)).manage(op));
  const call = (actor:Principal,op:unknown, message="我喜欢水墨风",p=policy) =>
    db.transaction(async tx=>(await MemoryStore.bind(tx,actor)).execute(p,randomUUID(),message,MemoryOperation.parse(op)));
  const recall = {action:"recall"};
  assert.equal((await call(alice,fact)).status,"disabled");
  for(const user of [alice,bob,otherTenant])await manage(user,settings);
  assert.equal(MemoryOperation.safeParse({...fact,uid:bob.uid}).success,false);
  assert.equal((await call(alice,{...fact,category:"职业"})).status,"denied");
  assert.equal((await call(alice,fact,"喜欢水墨风",{...policy,mode:"explicit"})).status,"denied");
  assert.equal((await call(alice,fact,"不要保存，我喜欢水墨风")).status,"denied");
  assert.equal((await call(alice,{...fact,negative:true},"我喜欢水墨风",{...policy,rememberNegativePreferences:false})).status,"denied");
  assert.equal((await call(alice,fact,"请记住喜欢水墨风",{...policy,mode:"explicit"})).status,"ok");
  assert.equal((await call(alice,{...fact,content:"临时"})).status,"denied");
  assert.equal((await call(alice,{...fact,content:"api_key=foo"})).status,"denied");
  assert.equal((await call(alice,fact,"还有什么偏好？")).status,"denied");
  assert.equal((await call(alice,fact)).status,"ok");
  const items = (await call(alice,recall)).items;
  assert.equal(items.length,1);
  const item=items[0]!;
  assert.equal(item.priority,9);
  assert.deepEqual((await call(alice,recall,"水墨",{...policy,autoRecall:false})).items,[]);
  assert.deepEqual((await call(alice,recall,"水墨",{...policy,exclude:["水墨"]})).items,[]);
  assert.equal((await call(alice,{action:"update",...ref(item),content:"偏爱工笔",evidence:"工笔"},"工笔",{...policy,rememberCorrections:false})).status,"denied");
  assert.deepEqual((await call(alice,{action:"search",query:"水墨"})).items,items);
  for(const user of [bob,otherTenant]){
    assert.deepEqual((await call(user,recall)).items,[]);
    await assert.rejects(manage(user,{action:"delete",...ref(item)}),/NOT_FOUND/);
    assert.equal((await call(user,{action:"update",...ref(item),content:"x",evidence:"喜欢"})).status,"denied");
  }
  await manage(alice,{...settings,requireApproval:true});
  const next=await call(alice,{action:"update",...ref(item),content:"偏好工笔",evidence:"我喜欢工笔"},"我喜欢工笔");
  assert.equal(next.status,"pending");
  assert.deepEqual((await call(alice,recall)).items,items);
  const pending=(await manage(alice,settings)).items.find(e=>e.state==="pending")!;
  const approved=await manage(alice,{action:"approve",...ref(pending)});
  assert.equal(approved.items.length,1);
  assert.equal(approved.items[0]!.content,"偏好工笔");
  await assert.rejects(manage(alice,{action:"edit",...ref(item),content:"stale"}),/VERSION_CONFLICT/);
  await manage(alice,{...settings,enabled:false});
  assert.deepEqual((await call(alice,recall)).items,[]);
  await manage(alice,settings);
  const forget={action:"delete",...ref(approved.items[0]!)};
  assert.equal((await call(alice,forget)).status,"denied");
  assert.equal((await call(alice,forget,"请忘记我的配色")).status,"pending");
  const remove=(await manage(alice,settings)).items.find(e=>e.state==="removal")!;
  assert.deepEqual((await manage(alice,{action:"approve",...ref(remove)})).items,[]);
  await call(alice,fact,"我喜欢水墨风",{...policy,expirationDays:1});
  await db.transaction(async tx=>{
    await MemoryStore.bind(tx,alice);
    await tx.query("UPDATE run_control.personal_memories SET expires_at=now()-interval '1 hour'");
  });
  assert.deepEqual((await call(alice,recall)).items,[]);
});

test("个人管理 API 不允许切换身份，已取消运行无法再读写",async t=>{
  const {db,pg}=await serviceDatabase("run_control");
  t.after(()=>pg.close());
  const repo=new RunRepository(db), secret=randomUUID()+randomUUID();
  const app=createRunControlApp({repository:repo,authenticateApi:async header=>
    (await jwtVerify(header!.slice(7),Buffer.from(secret))).payload.actor as Principal,
    authenticateWorker:async()=>"worker",ready:async()=>{}});
  const url=await app.listen({port:0,host:"127.0.0.1"});
  const api=createApiApp({authenticate:async h=>h==="bob"?bob:alice,chat:async()=>assert.fail(),
    runs:serviceClient(url,secret,"dsh-agent-run-control")});
  t.after(async()=>{await api.close();await app.close();});
  const path="/api/v1/memories";
  assert.equal((await api.inject({url:path,method:"POST",payload:{...settings,uid:bob.uid}})).statusCode,400);
  const enabled=await api.inject({url:path,method:"POST",payload:settings});
  assert.equal(enabled.statusCode,200,enabled.body);
  const messageId=randomUUID(),sessionId=randomUUID();
  const run=await repo.accept({eventId:randomUUID(),eventType:"conversation.message.accepted.v1",producer:"dsh-agent-chat",
    tenantId:alice.tenantId,ownerUid:alice.uid,sessionId,subjectId:messageId,occurredAt:new Date().toISOString(),traceId:"test",payload:{messageId}});
  const claim=(await repo.claim("worker"))!;
  await repo.input("worker",run.id,claim.lease,async()=>ExecutionInput.parse({runId:run.id,capturedAt:new Date().toISOString(),definition:{...definition,memory:policy},
    context:{sessionId,messageId,truncated:false,binding:{agentDefinitionId:definition.id,agentDefinitionVersion:definition.version,workspaceId:randomUUID()},
      messages:[{id:messageId,sessionId,role:"user",content:"我喜欢水墨风",createdAt:new Date().toISOString()}]}}));
  const request=(operation:unknown)=>app.inject({method:"POST",url:"/worker/v1/runs/"+run.id+"/memory",payload:{...claim.lease,operation}});
  assert.equal((await request(fact)).json().status,"ok");
  assert.equal((await api.inject(path)).json().items[0].content,fact.content);
  assert.deepEqual((await api.inject({url:path,headers:{authorization:"bob"}})).json().items,[]);
  await repo.cancel(alice,run.id);
  assert.equal((await request({action:"recall"})).statusCode,409);
  assert.equal((await request(fact)).statusCode,409);
});
