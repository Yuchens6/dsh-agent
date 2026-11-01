import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { FileDiff, FileChangePage } from "@dsh-agent/contracts";
import { WorkspaceRepository } from "../dsh-agent-workspace/src/repository.js";
import { createWorkspaceApp } from "../dsh-agent-workspace/src/app.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { serviceClient } from "../dsh-agent-api/src/chat-client.js";
import { serviceVerifier } from "../dsh-agent-workspace/src/auth.js";
import { textDiff } from "../dsh-agent-workspace/src/diff.js";
import { HISTORY_BYTES } from "../dsh-agent-workspace/src/changes.js";
import { alice, bob, otherTenant } from "./helpers.js";
import { serviceDatabase, MemoryBlobs, serviceSecrets } from "./workspace-catalog-helpers.js";

test("Diff: 行号、中文、末尾换行和 CRLF 均精确保留，大差异有界降级", () => {
  const diff = textDiff("开头\n旧内容\n结尾\n", "开头\n新内容\n结尾\n");
  assert.deepEqual(diff.lines.map(x => [x.kind, x.oldLine, x.newLine, x.text]), [
    ["context",1,1,"开头"],["removed",2,null,"旧内容"],["added",null,2,"新内容"],["context",3,3,"结尾"]]);
  assert.equal(diff.addedLines,1); assert.equal(diff.removedLines,1);
  assert.equal(textDiff("", "").lines.length,0);
  assert.equal(textDiff("x", "x\n").lines[0]!.noNewline,true);
  assert.equal(textDiff("x\r\n", "x\n").removedLines,1);
  const large=textDiff("old\n".repeat(2000),"new\n".repeat(2000));
  assert.equal(large.algorithm,"coarse");assert.equal(large.truncated,true);assert.equal(large.lines.length,2000);
  assert.equal(large.addedLines,2000);assert.equal(large.removedLines,2000);
  const mostlySame=textDiff("a\n".repeat(2000)+"old\n", "a\n".repeat(2000)+"new\n");
  assert.equal(mostlySame.algorithm,"lcs");assert.equal(mostlySame.lines[0]!.kind,"gap");assert.ok(mostlySame.lines.length<10);
});

test("Diff: 同文件多运行提交准确归属，手动删除独立记录，GC 后仍能查看",async t=>{
  const {pg,db}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const blobs=new MemoryBlobs(),repo=new WorkspaceRepository(db,blobs),{id}=await repo.ensure(alice);
  const a={runId:randomUUID(),attempt:1},b={runId:randomUUID(),attempt:2};
  const first=await repo.write(alice,id,{path:"a.txt",content:"旧\n",expectedVersion:null},undefined,a);
  const second=await repo.write(alice,id,{path:first.path,content:"新\n",expectedVersion:first.version},undefined,b);
  const same=await repo.write(alice,id,{path:first.path,content:"新\n",expectedVersion:second.version},undefined,b);
  await repo.delete(alice,id,first.path,same.version);
  const page=FileChangePage.parse(await repo.changes(alice,id,{limit:2}));
  assert.deepEqual(page.items.map(x=>x.kind),["deleted","unchanged"]);
  assert.equal(page.items[0]!.source,"user");assert.equal(page.items[0]!.runId,null);
  const next=await repo.changes(alice,id,{limit:2,after:page.nextCursor!});
  assert.deepEqual(next.items.map(x=>x.kind),["modified","added"]);assert.equal(next.nextCursor,null);
  const filter=await repo.changes(alice,id,{limit:20,runId:a.runId});assert.equal(filter.items.length,1);
  assert.equal(filter.items[0]!.afterVersion,first.version);
  assert.equal((await repo.changes(alice,id,{limit:20,runId:b.runId})).items.length,2);
  const changed=next.items[0]!;
  assert.equal(changed.attempt,2);assert.equal(changed.beforeVersion,first.version);assert.equal(changed.afterVersion,second.version);
  await db.query("UPDATE workspace.blobs SET retired_at=now()-interval '2 hours' WHERE state='retired'");
  while(await repo.collectOne()) { /* Remove all retired objects, keep independent snapshots. */ }
  assert.equal(blobs.objects.size,0);
  const diff=FileDiff.parse(await repo.diff(alice,id,changed.id));
  assert.deepEqual(diff.lines.map(x=>x.text),["旧","新"]);
  assert.equal((await repo.diff(alice,id,page.items[0]!.id)).removedLines,1);
  for(const actor of [bob,otherTenant]) {
    await assert.rejects(repo.changes(actor,id,{limit:20}),/NOT_FOUND/);
    await assert.rejects(repo.diff(actor,id,changed.id),/NOT_FOUND/);
  }
  const project=await repo.ensure(alice,randomUUID());
  await assert.rejects(repo.diff(alice,project.id,changed.id),/NOT_FOUND/);
});

test("Diff: 写入冲突、存储失败、授权撤销及历史插入失败均不产生虚假提交",async t=>{
  const {pg,db}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const blobs=new MemoryBlobs(),repo=new WorkspaceRepository(db,blobs),{id}=await repo.ensure(alice);
  const file=await repo.write(alice,id,{path:"a",content:"original",expectedVersion:null});
  await assert.rejects(repo.write(alice,id,{path:"a",content:"bad",expectedVersion:null}),/VERSION_CONFLICT/);
  blobs.failPut=true;
  await assert.rejects(repo.write(alice,id,{path:"a",content:"bad",expectedVersion:file.version}),/DEPENDENCY_UNAVAILABLE/);
  blobs.failPut=false;let checks=0;
  await assert.rejects(repo.write(alice,id,{path:"a",content:"bad",expectedVersion:file.version},async()=>{
    if(++checks===2)throw new Error("lease lost");
  }),/lease lost/);
  // Constraint failure is injected into the history insert, after file metadata was updated in the same transaction.
  await assert.rejects(repo.write(alice,id,{path:"a",content:"bad",expectedVersion:file.version},undefined,{runId:randomUUID(),attempt:0}));
  assert.equal((await repo.read(alice,id,"a")).content,"original");
  assert.equal((await repo.changes(alice,id,{limit:20})).items.length,1);
  const results=await Promise.allSettled(["left","right"].map(content=>repo.write(alice,id,{path:"a",content,expectedVersion:file.version})));
  assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
  assert.equal((await repo.changes(alice,id,{limit:20})).items.length,2);
});

test("Diff: 快照容量淘汰、读取时过期与物理回收保留变更元数据",async t=>{
  const {pg,db}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const repo=new WorkspaceRepository(db,new MemoryBlobs()),{id}=await repo.ensure(alice);
  const file=await repo.write(alice,id,{path:"a",content:"old",expectedVersion:null});
  const old=(await repo.changes(alice,id,{limit:20})).items[0]!;
  // Simulate a full historical budget without allocating hundreds of unrelated test blobs.
  await db.query("UPDATE workspace.file_changes SET snapshot_bytes=$1 WHERE id=$2",[HISTORY_BYTES,old.id]);
  await repo.write(alice,id,{path:"a",content:"new",expectedVersion:file.version});
  assert.equal((await repo.diff(alice,id,old.id)).change.diffStatus,"expired");
  const latest=(await repo.changes(alice,id,{limit:20})).items[0]!;
  await db.query("UPDATE workspace.file_changes SET created_at=now()-interval '31 days' WHERE id=$1",[latest.id]);
  const expired=await repo.diff(alice,id,latest.id);
  assert.equal(expired.change.diffStatus,"expired");assert.deepEqual(expired.lines,[]);
  assert.equal(await repo.collectOne(),true);
  const rows=(await db.query("SELECT * FROM workspace.file_changes")).rows;
  assert.equal(rows.length,2);assert.ok(rows.every(r=>r.before_text===null&&r.after_text===null&&r.snapshot_bytes===0));
});

test("Diff: 二进制发布回执重放只生成一条历史记录",async t=>{
  const {pg,db}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const repo=new WorkspaceRepository(db,new MemoryBlobs()),{id}=await repo.ensure(alice);
  const run={runId:randomUUID(),attempt:1},job=randomUUID();
  for(let i=0;i<2;i++)await repo.writePresentation(alice,id,"draft.pptx",null,Buffer.from([0x50,0x4b,0x03,0x04]),job,"scope",async()=>{},run);
  const page=await repo.changes(alice,id,{limit:20,runId:run.runId});assert.equal(page.items.length,1);
  const diff=FileDiff.parse(await repo.diff(alice,id,page.items[0]!.id));
  assert.equal(diff.change.diffStatus,"binary");assert.equal(diff.change.afterBytes,4);assert.deepEqual(diff.lines,[]);
});

test("Diff: UTF-8 BOM 是实际内容的一部分，覆盖前后不得被解码器吞掉",async t=>{
  const {pg,db}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const repo=new WorkspaceRepository(db,new MemoryBlobs()),{id}=await repo.ensure(alice);
  const file=await repo.write(alice,id,{path:"bom.txt",content:"\uFEFFhello",expectedVersion:null});
  await repo.write(alice,id,{path:"bom.txt",content:"hello",expectedVersion:file.version});
  const change=(await repo.changes(alice,id,{limit:1})).items[0]!;
  assert.equal(change.kind,"modified");
  assert.equal((await repo.diff(alice,id,change.id)).lines[0]!.text,"\uFEFFhello");
});

test("Diff HTTP: API→Workspace 独立凭据、严格查询、本人授权与不缓存响应",async t=>{
  const {pg,db}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const repo=new WorkspaceRepository(db,new MemoryBlobs()),{id}=await repo.ensure(alice);
  await repo.write(alice,id,{path:"a",content:"x",expectedVersion:null});
  const backend=createWorkspaceApp({repository:repo,ready:async()=>{},authenticate:serviceVerifier({api:serviceSecrets.apiWorkspace,chat:serviceSecrets.chatWorkspace})});t.after(()=>backend.close());
  const url=await backend.listen({host:"127.0.0.1",port:0});
  const app=createApiApp({authenticate:async header=>header==="bob"?bob:alice,chat:async()=>{throw new Error("Unused");},workspace:serviceClient(url,serviceSecrets.apiWorkspace,"dsh-agent-workspace")});t.after(()=>app.close());
  const base=`/api/v1/workspaces/${id}/changes`;
  const response=await app.inject({url:base});assert.equal(response.statusCode,200);assert.equal(response.headers["cache-control"],"no-store");
  const page=FileChangePage.parse(response.json());
  const detail=await app.inject({url:base+"/"+page.items[0]!.id});assert.equal(detail.statusCode,200);FileDiff.parse(detail.json());
  for(const query of ["?limit=101","?runId=invalid","?source=agent","?after=bad"])assert.equal((await app.inject({url:base+query})).statusCode,400);
  assert.equal((await app.inject({url:base,headers:{authorization:"bob"}})).statusCode,404);
  assert.equal((await app.inject({url:base+"/"+page.items[0]!.id,headers:{authorization:"bob"}})).statusCode,404);
});
