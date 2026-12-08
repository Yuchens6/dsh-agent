import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { FileSummaryJob,PPTX_MEDIA_TYPE } from "@dsh-agent/contracts";
import { FileSummaries } from "../dsh-agent-workspace/src/summaries.js";
import { summaryText } from "../dsh-agent-workspace/src/summary-text.js";
import { WorkspaceRepository } from "../dsh-agent-workspace/src/repository.js";
import { createWorkspaceApp } from "../dsh-agent-workspace/src/app.js";
import { serviceDatabase,MemoryBlobs } from "./workspace-catalog-helpers.js";
import { alice } from "./helpers.js";
// @ts-expect-error synthetic ZIP fixture is shared with browser-independent JS tests.
import { skillZip } from "./skill-fixture.mjs";
const finish=(job:Record<string,unknown>,state="ready",text="文件内容摘要")=>({workspaceId:job.workspaceId,path:job.path,version:job.version,leaseId:job.leaseId,state,text,model:"test-model",usage:[]});
test("文件总结：提交入队、版本绑定、覆盖丢弃旧结果和删除不显示",async t=>{
  const {db,pg}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const blobs=new MemoryBlobs(),repo=new WorkspaceRepository(db,blobs),queue=new FileSummaries(db,blobs),{id}=await repo.ensure(alice);
  const origin={sessionId:randomUUID(),runId:randomUUID(),attempt:1};
  const a=await repo.write(alice,id,{path:"a.md",content:"原始内容",expectedVersion:null},undefined,origin);
  const first=FileSummaryJob.parse((await queue.claim()).job);assert.equal(first.content,"原始内容");
  assert.equal((await queue.claim()).job,null,"leased task must not be claimed twice");
  const b=await repo.write(alice,id,{path:a.path,content:"更新内容",expectedVersion:a.version});
  assert.equal((await queue.finish(finish(first))).accepted,false);
  const tree=await repo.sessionFiles(alice,id,origin.sessionId,{limit:20});assert.equal(tree.items[0]!.summary!.text,null);
  const second=FileSummaryJob.parse((await queue.claim()).job);assert.equal(second.version,b.version);
  assert.equal((await queue.finish(finish(second,"ready","新版总结"))).accepted,true);
  assert.equal((await queue.finish(finish(second,"ready","新版总结"))).accepted,true);
  assert.equal((await repo.sessionFiles(alice,id,origin.sessionId,{limit:20})).items[0]!.summary!.text,"新版总结");
  await repo.delete(alice,id,b.path,b.version);
  assert.equal((await repo.sessionFiles(alice,id,origin.sessionId,{limit:20})).items[0]!.summary,null);
  assert.equal((await db.query("SELECT count(*) AS count FROM workspace.file_summary_attempts")).rows[0]!.count,2);
});
test("文件总结：失败重试封顶、过期租约恢复、无正文记录错误",async t=>{
  const {db,pg}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const blobs=new MemoryBlobs(),repo=new WorkspaceRepository(db,blobs),queue=new FileSummaries(db,blobs),{id}=await repo.ensure(alice);
  await repo.write(alice,id,{path:"empty.txt",content:"",expectedVersion:null},undefined,{runId:randomUUID(),attempt:1});
  const old=FileSummaryJob.parse((await queue.claim()).job);assert.equal(old.content,"");
  await db.query("UPDATE workspace.file_summaries SET lease_until=now()-interval '1 second'");
  const retry=FileSummaryJob.parse((await queue.claim()).job);assert.notEqual(retry.leaseId,old.leaseId);
  assert.equal((await queue.finish(finish(old))).accepted,false);
  await queue.finish(finish(retry,"failed"));await db.query("UPDATE workspace.file_summaries SET available_at=now()-interval '1 second'");
  const final=FileSummaryJob.parse((await queue.claim()).job);await queue.finish(finish(final,"failed"));
  assert.equal((await queue.claim()).job,null);assert.equal((await db.query("SELECT state FROM workspace.file_summaries")).rows[0]!.state,"failed");
});
test("文件总结：PPTX 提取按页排序、实体解码、无文本与超大解压拒绝",async()=>{
  const bytes=skillZip([{path:"ppt/slides/slide2.xml",content:"<a:t>第二页 &amp; 结论</a:t>"},{path:"ppt/slides/slide1.xml",content:"<a:t>第一&#x9875;</a:t>"}]);
  const result=await summaryText(bytes,PPTX_MEDIA_TYPE);assert.equal(result.partial,true);assert.match(result.content,/第一页[\s\S]*第二页 & 结论/);
  await assert.rejects(summaryText(skillZip([{path:"ppt/slides/slide1.xml",content:"<empty/>"}]),PPTX_MEDIA_TYPE));
  await assert.rejects(summaryText(skillZip([{path:"ppt/slides/slide1.xml",content:"x".repeat(1024*1024+1)}],{deflate:true}),PPTX_MEDIA_TYPE));
});
test("文件总结接口：独立服务认证，不接受用户凭据和任意任务参数",async t=>{
  const {db,pg}=await serviceDatabase("workspace");t.after(()=>pg.close());const blobs=new MemoryBlobs();
  const secret="test-only-file-summary-service-secret-32",app=createWorkspaceApp({repository:new WorkspaceRepository(db,blobs),authenticate:async()=>{throw new Error("unused");},ready:async()=>{},summaries:{queue:new FileSummaries(db,blobs),secret}});t.after(()=>app.close());
  const url="/summary/v1/claim";assert.equal((await app.inject({method:"POST",url,payload:{}})).statusCode,401);
  const token=await new SignJWT({}).setProtectedHeader({alg:"HS256"}).setIssuer("dsh-agent-file-summary").setAudience("dsh-agent-workspace-summary").setIssuedAt().setExpirationTime("30s").sign(new TextEncoder().encode(secret));
  const headers={authorization:"Bearer "+token};const result=await app.inject({method:"POST",url,headers,payload:{}});assert.equal(result.statusCode,200);assert.equal(result.json().job,null);
  assert.equal((await app.inject({method:"POST",url,headers,payload:{workspaceId:randomUUID()}})).statusCode,400);
});
