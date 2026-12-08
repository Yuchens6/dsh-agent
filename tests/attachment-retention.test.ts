import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp,rm,stat,mkdir,writeFile,rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { NativeAttachments,attachmentScope } from "../dsh-agent-chat/src/attachments.js";
import { AttachmentRetentionEnv } from "../dsh-agent-chat/src/attachment-retention.js";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { withNativeAttachments } from "../dsh-agent-runtime-dsh/src/attachments.js";
import { database,alice,bob,testBinding,secret,capabilitySecret } from "./helpers.js";
import { createChatApp } from "../dsh-agent-chat/src/app.js";
import { serviceVerifier,capabilitySigner } from "../dsh-agent-chat/src/auth.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { chatClient } from "../dsh-agent-api/src/chat-client.js";

const upload={name:"expire.txt",mediaType:"",data:Buffer.from("expiry evidence").toString("base64")};
async function fixture(t:any){
  const {db,pg}=await database(),root=await mkdtemp(join(tmpdir(),"dsh-retention-"));
  t.after(async()=>{await pg.close();await rm(root,{recursive:true,force:true});});
  const service=new NativeAttachments(db,root,undefined,{DSH_ATTACHMENT_TTL_SECONDS:60});
  const chat=new ChatRepository(db,testBinding);
  async function expire(id:string,seconds=7201){await db.query("UPDATE chat.attachments SET expires_at=clock_timestamp()-$2*interval '1 second' WHERE id=$1",[id,seconds]);}
  async function path(ref:any){return withNativeAttachments(root,attachmentScope(alice),async({store})=>ref.file?store.fileHostPath(ref.file):store.imageHostPath(ref.image));}
  return {db,root,service,chat,expire,path};
}

test("附件保留配置：默认关闭，校验过期/扫描/保护间隔",()=>{
  assert.equal(AttachmentRetentionEnv.parse({}).DSH_ATTACHMENT_TTL_SECONDS,0);
  for(const invalid of [{DSH_ATTACHMENT_TTL_SECONDS:-1},{DSH_ATTACHMENT_TTL_SECONDS:"invalid"},{DSH_ATTACHMENT_CLEANUP_INTERVAL_SECONDS:0},{DSH_ATTACHMENT_CLEANUP_GRACE_SECONDS:3599}])assert.throws(()=>AttachmentRetentionEnv.parse(invalid));
});

test("附件过期：上传快照、HTTP 410、引用拒绝、保护期与磁盘清理、历史保留",async t=>{
  const f=await fixture(t),file=await f.service.upload(alice,upload,"expiry-file");
  assert.ok(Date.parse(file.expiresAt!)>Date.now());assert.equal(f.service.config().retentionSeconds,60);
  assert.deepEqual(await f.service.upload(alice,upload,"expiry-file"),file);
  const started=await f.chat.start(alice,{title:"expiry",content:"read",attachmentIds:[file.id]},"expiry-session","trace");
  const storedPath=await f.path(file);await f.expire(file.id,1);
  await assert.rejects(f.chat.start(alice,{title:"expired",content:"read",attachmentIds:[file.id]},"expiry-rejected","trace"),{code:"ATTACHMENT_EXPIRED"});
  await assert.rejects(f.service.download(bob,file.id),{code:"NOT_FOUND"});
  await assert.rejects(f.service.upload(alice,upload,"expiry-file"),{code:"ATTACHMENT_EXPIRED"});
  assert.equal(await f.service.cleanupExpired(),0);await stat(storedPath);
  const upstream=createChatApp({repository:f.chat,attachments:f.service,authenticate:serviceVerifier(secret),signCapability:capabilitySigner(capabilitySecret),ready:async()=>{}});
  const address=await upstream.listen({host:"127.0.0.1",port:0}),api=createApiApp({authenticate:async()=>alice,chat:chatClient(address,secret)});
  t.after(async()=>{await api.close();await upstream.close();});
  const denied=await api.inject({url:`/api/v1/attachments/${file.id}/download`});assert.equal(denied.statusCode,410);assert.equal(denied.json().error.code,"ATTACHMENT_EXPIRED");
  await f.expire(file.id);assert.equal(await f.service.cleanupExpired(),1);await assert.rejects(stat(storedPath),{code:"ENOENT"});
  assert.equal(await f.service.cleanupExpired(),0);
  assert.equal((await f.chat.history(alice,started.session.id,20)).items[0]!.content,"read");
  assert.equal((await f.chat.attachments(alice,started.session.id,20)).items[0]!.id,file.id);
  const reupload=await f.service.upload(alice,upload,"expiry-new-upload");assert.notEqual(reupload.id,file.id);assert.equal((await f.service.download(alice,reupload.id)).dataBase64,upload.data);
});

test("附件清理：同内容不同名字、相同名字引用、永久附件及待上传记录不误删",async t=>{
  const f=await fixture(t);
  const a=await f.service.upload(alice,upload,"expiry-a"),b=await f.service.upload(alice,upload,"expiry-b"),c=await f.service.upload(alice,{...upload,name:"other.txt"},"expiry-c");
  const permanentService=new NativeAttachments(f.db,f.root),permanent=await permanentService.upload(alice,{...upload,name:"permanent.txt"},"expiry-permanent");
  assert.equal(permanent.expiresAt,null);
  await f.expire(a.id);assert.equal(await f.service.cleanupExpired(),1);await stat(await f.path(b));
  await f.expire(b.id);assert.equal(await f.service.cleanupExpired(),1);await assert.rejects(stat(await f.path(b)),{code:"ENOENT"});
  assert.equal((await f.service.download(alice,c.id)).dataBase64,upload.data);
  await f.expire(c.id);
  await f.db.query("INSERT INTO chat.attachments(id,tenant_id,owner_uid,idempotency_key,request_hash,reserved_bytes) VALUES('10000000-0000-4000-8000-000000000001',$1,$2,'pending','pending',5)",[alice.tenantId,alice.uid]);
  assert.equal(await f.service.cleanupExpired(),0);
  await f.db.query("DELETE FROM chat.attachments WHERE id='10000000-0000-4000-8000-000000000001'");
  assert.equal(await f.service.cleanupExpired(),1);
  assert.equal((await f.service.download(alice,permanent.id)).dataBase64,upload.data);
  // Remove the last reference: the canonical object hard link must also disappear.
  await f.expire(permanent.id);assert.equal(await f.service.cleanupExpired(),1);
  const hash=permanent.file!.attachmentId.slice(7);
  await assert.rejects(stat(join(f.root,attachmentScope(alice),"attachments","v1","file-objects",hash.slice(0,2),hash)),{code:"ENOENT"});
});

test("图片过期：原图与最后一个图片引用的派生缓存清理",async t=>{
  const f=await fixture(t),bytes=await sharp({create:{width:8,height:8,channels:3,background:"red"}}).png().toBuffer();
  const file=await f.service.upload(alice,{name:"image.png",mediaType:"image/png",data:bytes.toString("base64")},"expiry-image");
  const cache=join(f.root,attachmentScope(alice),"cache","attachments","request-images","aa","a".repeat(64));await mkdir(join(cache,".."),{recursive:true});await writeFile(cache,"derived");
  await f.expire(file.id);assert.equal(await f.service.cleanupExpired(),1);
  await assert.rejects(stat(await f.path(file)),{code:"ENOENT"});await assert.rejects(stat(cache),{code:"ENOENT"});
});

test("清理失败：不递归删除异常目录，其他候选继续，失败记录可重试",async t=>{
  const f=await fixture(t),broken=await f.service.upload(alice,upload,"expiry-broken");
  const good=await f.service.upload(alice,{...upload,name:"good.txt",data:Buffer.from("different data").toString("base64")},"expiry-good");
  const path=await f.path(broken);await rm(path);await mkdir(path);
  await f.expire(broken.id,8000);await f.expire(good.id);
  await assert.rejects(f.service.cleanupExpired(),/incomplete/);
  assert.equal((await f.db.query("SELECT purged_at FROM chat.attachments WHERE id=$1",[broken.id])).rows[0]!.purged_at,null);
  assert.ok((await f.db.query("SELECT purged_at FROM chat.attachments WHERE id=$1",[good.id])).rows[0]!.purged_at);
  assert.equal((await stat(path)).isDirectory(),true);
  await rmdir(path);assert.equal(await f.service.cleanupExpired(),1);
});
