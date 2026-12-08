import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentSpace,availableAttachmentBytes,isStorageFull } from "../dsh-agent-chat/src/attachment-space.js";
import { NativeAttachments } from "../dsh-agent-chat/src/attachments.js";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { database,alice,secret,capabilitySecret,testBinding } from "./helpers.js";
import { createChatApp } from "../dsh-agent-chat/src/app.js";
import { serviceVerifier,capabilitySigner } from "../dsh-agent-chat/src/auth.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { chatClient } from "../dsh-agent-api/src/chat-client.js";

const upload={name:"space.txt",mediaType:"",data:Buffer.from("disk evidence").toString("base64")};
async function fixture(t:any){
  const {pg,db}=await database(),root=await mkdtemp(join(tmpdir(),"dsh-space-"));
  t.after(async()=>{await pg.close();await rm(root,{recursive:true,force:true});});
  return {db,root};
}

test("附件容量：累计元数据超过 128 MiB、257 条记录仍可上传",async t=>{
  const {db,root}=await fixture(t),service=new NativeAttachments(db,root);
  const original=await service.upload(alice,upload,"space-initial");
  // Seed accounting boundaries without writing hundreds of megabytes of test data.
  await db.query(`INSERT INTO chat.attachments(id,tenant_id,owner_uid,idempotency_key,request_hash,reserved_bytes,file,media_type)
    SELECT md5('space-test-'||n)::uuid,$1,$2,'seed-'||n,'seed',1048576,$3::jsonb,'text/plain' FROM generate_series(1,257) n`,
    [alice.tenantId,alice.uid,JSON.stringify(original.file)]);
  const next=await service.upload(alice,upload,"space-after-old-quota");
  assert.notEqual(next.id,original.id);
  assert.equal((await service.download(alice,next.id)).dataBase64,upload.data);
});

test("磁盘空间：真实目录检测、并发预留、释放及包装错误识别",async t=>{
  const root=await mkdtemp(join(tmpdir(),"dsh-space-check-"));t.after(()=>rm(root,{recursive:true,force:true}));
  assert.ok(await availableAttachmentBytes(join(root,"new"))>0n);
  const space=new AttachmentSpace(root,async()=>100000n);
  const results=await Promise.allSettled([space.reserve(10000),space.reserve(10000)]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  const failure=results.find(r=>r.status==="rejected") as PromiseRejectedResult;
  assert.equal(failure.reason.code,"STORAGE_FULL");
  const success=results.find(r=>r.status==="fulfilled") as PromiseFulfilledResult<()=>void>;
  success.value();success.value();(await space.reserve(10000))();
  assert.equal(isStorageFull(new Error("DSH write failed",{cause:Object.assign(new Error("disk full"),{code:"ENOSPC"})})),true);
  assert.equal(isStorageFull({code:"EDQUOT"}),true);
  assert.equal(isStorageFull({code:"EACCES"}),false);
  const cycle:any={};cycle.cause=cycle;assert.equal(isStorageFull(cycle),false);
});

test("磁盘不足：HTTP 507 透传、失败清理、恢复重试和已成功请求重放",async t=>{
  const {db,root}=await fixture(t);let free=0n,probeFailed=false;
  const space=new AttachmentSpace(root,async()=>{if(probeFailed)throw new Error("probe unavailable");return free;});
  const service=new NativeAttachments(db,root,space);
  const upstream=createChatApp({repository:new ChatRepository(db,testBinding),attachments:service,authenticate:serviceVerifier(secret),signCapability:capabilitySigner(capabilitySecret),ready:async()=>{}});
  const address=await upstream.listen({host:"127.0.0.1",port:0});
  const api=createApiApp({authenticate:async()=>alice,chat:chatClient(address,secret)});
  t.after(async()=>{await api.close();await upstream.close();});
  const request={method:"POST" as const,url:"/api/v1/attachments",headers:{"idempotency-key":"space-retry"},payload:upload};
  const denied=await api.inject(request);assert.equal(denied.statusCode,507);assert.equal(denied.json().error.code,"STORAGE_FULL");
  assert.equal(Number((await db.query("SELECT count(*) AS count FROM chat.attachments")).rows[0]!.count),0);
  probeFailed=true;assert.equal((await api.inject(request)).statusCode,503);
  probeFailed=false;free=1000000n;const accepted=await api.inject(request);assert.equal(accepted.statusCode,201,accepted.body);
  free=0n;probeFailed=true;const replay=await api.inject(request);assert.equal(replay.statusCode,201);assert.deepEqual(replay.json(),accepted.json());
  // A converter failure must return its disk reservation as well as its DB row.
  probeFailed=false;free=4n*1024n*1024n+64n*1024n;
  await assert.rejects(service.upload(alice,{name:"broken.png",mediaType:"image/png",data:upload.data},"space-invalid-image"),{code:"INVALID_REQUEST"});
  assert.ok((await service.upload(alice,upload,"space-after-failure")).file);
});
