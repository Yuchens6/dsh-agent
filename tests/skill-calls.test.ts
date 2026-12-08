import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ExecutionInput, SkillCallPage, type RunProgress } from "@dsh-agent/contracts";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { createRunControlApp } from "../dsh-agent-run-control/src/app.js";
import { authenticators } from "../dsh-agent-run-control/src/auth.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { serviceClient } from "../dsh-agent-api/src/chat-client.js";
import { serviceDatabase, definition } from "./workspace-catalog-helpers.js";
import { alice,bob,otherTenant,secret } from "./helpers.js";

async function fixture(workflow=false) {
  const {pg,db}=await serviceDatabase("run_control"),repo=new RunRepository(db),sessionId=randomUUID(),messageId=randomUUID();
  const run=await repo.accept({eventId:randomUUID(),eventType:"conversation.message.accepted.v1",producer:"dsh-agent-chat",tenantId:alice.tenantId,ownerUid:alice.uid,
    sessionId,subjectId:messageId,payload:{messageId},occurredAt:new Date().toISOString(),traceId:"skill-trace"});
  const claim=(await repo.claim("worker"))!;
  const input=ExecutionInput.parse({runId:run.id,capturedAt:new Date().toISOString(),definition:{...definition,
    skills:[{id:"inline-id",name:"brief",version:3,instructions:"PRIVATE_INSTRUCTIONS",invocation:{modelInvocable:false,userInvocable:true}}],
    ...(workflow?{workflow:{steps:[{id:"step-a",instructions:"A",tools:[],maxTurns:2},{id:"step-b",instructions:"B",tools:[],maxTurns:2}]}}:{})},
    skillLibrary:[{id:"lib-id",version:5,name:"review-kit",digest:"a".repeat(64),description:"Review",instructions:"PRIVATE_LIBRARY",invocation:{modelInvocable:true,userInvocable:true},resources:[{path:"references/check.md",content:"PRIVATE_RESOURCE"}]}],
    context:{sessionId,messageId,truncated:false,binding:{workspaceId:randomUUID(),agentDefinitionId:definition.id,agentDefinitionVersion:1},
      messages:[{id:messageId,sessionId,role:"user",content:"test",createdAt:new Date().toISOString()}]}});
  await repo.input("worker",run.id,claim.lease,async()=>input);
  let sequence=0;
  const send=async(report:RunProgress)=>{await repo.reportProgress("worker",run.id,{lease:claim.lease,sequence:sequence+1,report});sequence++;};
  return{pg,db,repo,run,claim,input,send};
}
const start=(name:string|null="review-kit",trigger:"user"|"model"="model",operation:"load"|"resource"="load",resourcePath:string|null=null)=>
  ({kind:"skill",phase:"started",invocationId:randomUUID(),name,trigger,operation,resourcePath} as const);
const end=(id:string,success=true)=>({kind:"skill",phase:"finished",invocationId:id,status:success?"succeeded":"failed",durationMs:7,errorCode:success?null:"OPERATION_FAILED"} as const);

test("技能调用：冻结身份、每次调用、耗时、分页、资源加载和跨用户隔离",async t=>{
  const f=await fixture();t.after(()=>f.pg.close());const load=start();await f.send(load);await f.send(end(load.invocationId));
  const read=start("review-kit","model","resource","references/check.md");await f.send(read);await f.send(end(read.invocationId));
  const manual=start("brief","user");await f.send(manual);await f.send(end(manual.invocationId));
  const first=SkillCallPage.parse(await f.repo.skillCalls(alice,f.run.id,{limit:2}));
  assert.equal(first.items[0]!.skillId,"inline-id");assert.equal(first.items[0]!.version,3);assert.equal(first.items[0]!.trigger,"user");
  assert.equal(first.items[0]!.messageId,f.input.context.messageId);assert.equal(first.items[0]!.durationMs,7);assert.ok(first.items[0]!.completedAt);
  assert.equal(first.items[1]!.source,"library");assert.equal(first.items[1]!.resourcePath,"references/check.md");
  const second=await f.repo.skillCalls(alice,f.run.id,{limit:2,after:first.nextCursor!});assert.equal(second.items.length,1);assert.equal(second.nextCursor,null);
  assert.doesNotMatch(JSON.stringify(first),/PRIVATE_|instructions|content/);
  for(const actor of [bob,otherTenant])await assert.rejects(f.repo.skillCalls(actor,f.run.id,{limit:20}),/NOT_FOUND/);
});

test("技能调用：幂等重放、失序、伪造成功与缺少原生加载均拒绝",async t=>{
  const f=await fixture();t.after(()=>f.pg.close());const load=start("unknown");await f.send(load);
  const replay={lease:f.claim.lease,sequence:1,report:load};await f.repo.reportProgress("worker",f.run.id,replay);
  await assert.rejects(f.repo.reportProgress("worker",f.run.id,{...replay,report:{...load,name:"changed"}}),/IDEMPOTENCY_CONFLICT/);
  await assert.rejects(f.send(end(load.invocationId)),/FORBIDDEN/);await f.send(end(load.invocationId,false));
  const denied=start("brief");await f.send(denied);await assert.rejects(f.send(end(denied.invocationId)),/FORBIDDEN/);await f.send(end(denied.invocationId,false));
  const read=start("review-kit","model","resource","references/check.md");await f.send(read);await assert.rejects(f.send(end(read.invocationId)),/FORBIDDEN/);await f.send(end(read.invocationId,false));
  await assert.rejects(f.send(end(randomUUID())),/INVALID_STATE/);
  await assert.rejects(f.send(read),/INVALID_STATE/);
  assert.equal((await f.repo.skillCalls(alice,f.run.id,{limit:20})).items.length,3);
});

test("技能调用：取消和租约过期显示结果未确认，迟到结束不可覆盖",async t=>{
  const f=await fixture();t.after(()=>f.pg.close());const load=start();await f.send(load);
  await f.db.query("UPDATE run_control.runs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.run.id]);
  const expired=(await f.repo.skillCalls(alice,f.run.id,{limit:20})).items[0]!;assert.equal(expired.status,"interrupted");assert.equal(expired.durationMs,null);assert.equal(expired.completedAt,null);
  await f.repo.cancel(alice,f.run.id);await assert.rejects(f.send(end(load.invocationId)),/LEASE_LOST/);
  assert.equal((await f.repo.skillCalls(alice,f.run.id,{limit:20})).items[0]!.errorCode,"RESULT_UNCONFIRMED");
});

test("技能调用：记录与进度确认同事务回滚，工作流步骤由服务端绑定",async t=>{
  const f=await fixture(true);t.after(()=>f.pg.close());await f.send({kind:"workflow",stepId:"step-a",state:"running"});
  const load=start();await f.send(load);
  await f.db.query("ALTER TABLE run_control.progress_receipts ADD CONSTRAINT injected_receipt_failure CHECK(sequence<3)");
  await assert.rejects(f.send(end(load.invocationId)));
  assert.equal((await f.repo.skillCalls(alice,f.run.id,{limit:20})).items[0]!.status,"running");
  await f.db.query("ALTER TABLE run_control.progress_receipts DROP CONSTRAINT injected_receipt_failure");await f.send(end(load.invocationId));
  await f.repo.reportUsage("worker",f.run.id,f.claim.lease,{phase:"started",call:1});
  await f.repo.reportUsage("worker",f.run.id,f.claim.lease,{phase:"finished",call:1,tokens:null});
  await f.send({kind:"workflow",stepId:"step-a",state:"succeeded",output:"done"});await f.send({kind:"workflow",stepId:"step-b",state:"running"});
  const read=start("review-kit","model","resource","references/check.md");await f.send(read);await assert.rejects(f.send(end(read.invocationId)),/FORBIDDEN/);
  const page=await f.repo.skillCalls(alice,f.run.id,{limit:20});assert.equal(page.items[0]!.stepId,"step-b");assert.equal(page.items[1]!.stepId,"step-a");
});

test("技能调用 HTTP：公开查询经服务认证，拒绝跨主体与非法分页，不缓存正文",async t=>{
  const f=await fixture();t.after(()=>f.pg.close());const load=start();await f.send(load);await f.send(end(load.invocationId));
  const auth=authenticators(secret,"test-only-runtime-key-at-least-32-bytes");
  const control=createRunControlApp({repository:f.repo,authenticateApi:auth.api,authenticateWorker:auth.worker,ready:async()=>{}});t.after(()=>control.close());
  const url=await control.listen({host:"127.0.0.1",port:0});
  const api=createApiApp({authenticate:async header=>header==="bob"?bob:alice,chat:async()=>{throw new Error("unused");},runs:serviceClient(url,secret,"dsh-agent-run-control")});t.after(()=>api.close());
  const path=`/api/v1/runs/${f.run.id}/skills`;
  const response=await api.inject(path);assert.equal(response.statusCode,200,response.body);SkillCallPage.parse(response.json());assert.equal(response.headers["cache-control"],"no-store");
  assert.equal((await api.inject({url:path,headers:{authorization:"bob"}})).statusCode,404);
  assert.equal((await api.inject(path+"?limit=101")).statusCode,400);assert.equal((await api.inject(path+"?after=invalid")).statusCode,400);
});
