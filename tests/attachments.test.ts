import { messagesEncoder } from "./messages-fixture.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import sharp from "sharp";
import { NativeAttachments,attachmentScope } from "../dsh-agent-chat/src/attachments.js";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { withNativeAttachments } from "../dsh-agent-runtime-dsh/src/attachments.js";
import { deepseekProvider } from "../dsh-agent-runtime-dsh/src/provider.js";
import { runEngine } from "../dsh-agent-runtime-dsh/src/engine.js";
import { database,alice,bob,otherTenant,testBinding } from "./helpers.js";
import { definition } from "./workspace-catalog-helpers.js";
import { ExecutionInput } from "@dsh-agent/contracts";
import { residentExecutor } from "../dsh-agent-runtime-dsh/src/resident-executor.js";
import { createChatApp } from "../dsh-agent-chat/src/app.js";
import { serviceVerifier,capabilitySigner } from "../dsh-agent-chat/src/auth.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { chatClient } from "../dsh-agent-api/src/chat-client.js";
import { secret,capabilitySecret } from "./helpers.js";
async function fixture(t:any){
  const {pg,db}=await database(),root=await mkdtemp(join(tmpdir(),"dsh-attachments-"));
  t.after(async()=>{await pg.close();await rm(root,{recursive:true,force:true});});
  const bytes=await sharp({create:{width:24,height:16,channels:3,background:"red"}}).png().toBuffer();
  const upload={name:"测试.png",mediaType:"image/png",data:bytes.toString("base64")};
  return {db,root,upload,service:new NativeAttachments(db,root),chat:new ChatRepository(db,testBinding)};
}
test("原生附件：真实规范化、幂等重放、隔离和消息关联",async t=>{
  const {service,upload,chat,db}=await fixture(t);
  const file=await service.upload(alice,upload,"upload-key-1");
  assert.match(file.image!.attachmentId,/^sha256:/);assert.equal(file.image!.width,24);
  assert.deepEqual(await service.upload(alice,upload,"upload-key-1"),file);
  await assert.rejects(service.upload(alice,{...upload,name:"另一个.png"},"upload-key-1"),{code:"IDEMPOTENCY_CONFLICT"});
  for(const actor of [bob,otherTenant])await assert.rejects(service.download(actor,file.id),{code:"NOT_FOUND"});
  const downloaded=await service.download(alice,file.id);
  assert.equal(Buffer.from(downloaded.dataBase64,"base64").length,file.image!.bytes);
  assert.equal(Number((await db.query("SELECT count(*) AS count FROM chat.conversations")).rows[0]!.count),0);
  await assert.rejects(chat.start(bob,{title:"图片分析",content:"分析",attachmentIds:[file.id]},"foreign-key","trace"),{code:"NOT_FOUND"});
  const started=await chat.start(alice,{title:"图片分析",content:"分析",attachmentIds:[file.id]},"first-message","trace");
  assert.deepEqual(started.message.attachments,[file]);
  assert.deepEqual(await chat.start(alice,{title:"图片分析",content:"分析",attachmentIds:[file.id]},"first-message","trace"),started);
  assert.equal((await chat.attachments(alice,started.session.id,20)).items[0]!.id,file.id);
  await assert.rejects(chat.attachments(bob,started.session.id,20),{code:"NOT_FOUND"});
  const context=await chat.executionContext(alice,started.session.id,started.message.id);
  assert.equal(context.attachmentScope,attachmentScope(alice));assert.deepEqual(context.messages[0]!.attachments,[file]);
  const next=await chat.send(alice,started.session.id,"继续分析附件","incremental-next","trace");
  const incremental=await chat.executionContext(alice,started.session.id,next.id,"native");
  assert.equal(incremental.messages.length,1);assert.equal(incremental.messages[0]!.id,next.id);
  assert.deepEqual(incremental.attachmentMessages,[{id:started.message.id,attachments:[file]}]);
  assert.equal(incremental.attachmentScope,attachmentScope(alice));
  await assert.rejects(chat.executionContext(bob,started.session.id,next.id,"native"),{code:"NOT_FOUND"});
});
test("原生附件：损坏内容被 DSH 拒绝且释放数据库预留",async t=>{
  const {service,upload,db}=await fixture(t);
  await assert.rejects(service.upload(alice,{...upload,data:Buffer.from("not an image").toString("base64")},"broken-image"),{code:"INVALID_REQUEST"});
  assert.equal(Number((await db.query("SELECT count(*) AS count FROM chat.attachments")).rows[0]!.count),0);
});
test("原生附件：DSH 上传 Files API、模型收到图片并复用原生索引",async t=>{
  const {service,upload,root,chat}=await fixture(t);
  const file=await service.upload(alice,upload,"native-image");
  const started=await chat.start(alice,{title:"图片分析",content:"描述图片",attachmentIds:[file.id]},"vision-start","trace");
  const context=await chat.executionContext(alice,started.session.id,started.message.id);
  const requests:any[]=[],uploads:Buffer[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=Buffer.concat(chunks);
    if(req.url==="/v1/files" && req.method==="POST"){
      const form=await new Response(body,{headers:{"content-type":req.headers["content-type"]!}}).formData();const image=form.get("file") as File;uploads.push(body);res.writeHead(200,{"content-type":"application/json"});
      res.end(JSON.stringify({id:"file-test-image",type:"file",size_bytes:image.size,created_at:new Date().toISOString(),filename:"image.png",mime_type:"image/png"}));return;
    }
    if(req.url!=="/v1/messages"){res.writeHead(404);res.end();return;}
    requests.push(JSON.parse(body.toString()));const encode=messagesEncoder();const end=res.end.bind(res);res.end=((chunk:string)=>end(encode(chunk))) as typeof res.end;res.writeHead(200,{"content-type":"text/event-stream"});
    res.end('data: '+JSON.stringify({choices:[{index:0,delta:{role:"assistant",content:"红色图片"},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}})+'\n\ndata: [DONE]\n\n');
  });server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const input=ExecutionInput.parse({runId:randomUUID(),capturedAt:new Date().toISOString(),context,definition:{...definition,model:{...definition.model,name:"deepseek-v4-flash-vision-exp"}}});
  const sessionRoot=join(root,"sessions");
  assert.equal(await withNativeAttachments(root,context.attachmentScope!,services=>runEngine(input,deepseekProvider("test-key",url,{},undefined,services),async()=>{throw new Error("Unexpected tool");},AbortSignal.timeout(10000),3,undefined,undefined,undefined,services,{root:sessionRoot})),"红色图片");
  // The next turn resumes the native image reference in a new child process.
  input.context.messages.push({...input.context.messages[0]!,id:randomUUID(),role:"assistant",content:"红色图片",attachments:[]});
  input.context.messageId=randomUUID();input.context.messages.push({...input.context.messages[0]!,id:input.context.messageId,content:"再描述一下",attachments:[]});
  const pool=residentExecutor({apiKey:"test-key",baseUrl:url,maxToolCalls:3,attachmentRoot:root,sessionRoot,maxSessions:1,idleMs:60000,maxRssBytes:1024**3});
  try{
  const execute=pool.execute;
  assert.equal(await execute(input,async()=>{throw new Error("Unexpected tool");},AbortSignal.timeout(10000)),"红色图片");
  assert.equal(uploads.length,1);assert.match(uploads[0]!.toString(),/expires_after\[seconds\]/);
  assert.equal(requests.length,2);assert.match(JSON.stringify(requests),/file-test-image/);
  assert.doesNotMatch(JSON.stringify(requests),/data:image|attachmentScope/);
  input.definition.model.name="deepseek-v4-flash";
  await assert.rejects(withNativeAttachments(root,context.attachmentScope!,services=>runEngine(input,deepseekProvider("test-key",url,{},undefined,services),async()=>{throw Error("Unexpected tool");},AbortSignal.timeout(5000),3)),/does not support/);
  assert.equal(requests.length,2,"Text-only model must not silently omit images");
  input.definition.model.name="deepseek-v4-flash-vision-exp";
  input.context.messages[0]!.attachments![0]!.expiresAt=new Date(Date.now()-1000).toISOString();
  input.context.messageId=randomUUID();input.context.messages.push({...input.context.messages.at(-1)!,id:input.context.messageId,content:"附件过期以后继续"});
  assert.equal(await execute(input,async()=>{throw new Error("Unexpected tool");},AbortSignal.timeout(10000)),"红色图片");
  assert.match(JSON.stringify(requests[2]),/附件已过期/);
  assert.doesNotMatch(JSON.stringify(requests[2]),/file-test-image/);
  // A second reopen verifies that the replacement event survives native validation.
  input.context.messageId=randomUUID();input.context.messages.push({...input.context.messages.at(-1)!,id:input.context.messageId,content:"继续回答"});
  assert.equal(await execute(input,async()=>{throw new Error("Unexpected tool");},AbortSignal.timeout(10000)),"红色图片");
  assert.doesNotMatch(JSON.stringify(requests[3]),/file-test-image/);
  assert.equal(uploads.length,1);
  assert.equal(pool.stats()[0]!.engineStarts,2,"expiry replaces attachment authority; the following turn reuses that native handle");
  }finally{await pool.close();}
});
test("附件 HTTP 链路：公开上传、下载、安全响应与会话查询",async t=>{
  const {service,upload,chat}=await fixture(t);
  const upstream=createChatApp({repository:chat,attachments:service,authenticate:serviceVerifier(secret),signCapability:capabilitySigner(capabilitySecret),ready:async()=>{}});
  const address=await upstream.listen({host:"127.0.0.1",port:0});let actor=alice;
  const api=createApiApp({authenticate:async()=>actor,chat:chatClient(address,secret)});
  t.after(async()=>{await api.close();await upstream.close();});
  assert.equal((await api.inject({url:"/api/v1/attachments/config"})).json().enabled,true);
  const request={method:"POST" as const,url:"/api/v1/attachments",headers:{"idempotency-key":"api-upload"},payload:upload};
  const response=await api.inject(request);assert.equal(response.statusCode,201,response.body);const file=response.json();
  assert.equal((await api.inject(request)).json().id,file.id);
  const download=await api.inject({url:`/api/v1/attachments/${file.id}/download`});
  assert.equal(download.statusCode,200,download.body);assert.equal(download.headers["x-content-type-options"],"nosniff");
  assert.match(String(download.headers["content-disposition"]),/^attachment;/);assert.equal(download.rawPayload.length,file.image!.bytes);
  const started=await api.inject({method:"POST",url:"/api/v1/sessions/start",headers:{"idempotency-key":"api-message"},payload:{title:"图片",content:"分析图片",attachmentIds:[file.id]}});
  assert.equal(started.statusCode,202,started.body);
  assert.equal((await api.inject({url:`/api/v1/sessions/${started.json().session.id}/attachments`})).json().items[0].id,file.id);
  // A 10 MiB document crosses the former 8 MiB document and 12 MiB JSON limits.
  const document=Buffer.alloc(10*1024*1024,"x");
  const docResponse=await api.inject({method:"POST",url:"/api/v1/attachments",headers:{"idempotency-key":"api-document"},payload:{name:"large.txt",mediaType:"",data:document.toString("base64")}});
  assert.equal(docResponse.statusCode,201,docResponse.body);
  const doc=docResponse.json();assert.equal(doc.file.bytes,document.length);assert.equal(doc.image,undefined);
  const docDownload=await api.inject({url:`/api/v1/attachments/${doc.id}/download`});
  assert.equal(docDownload.statusCode,200);assert.deepEqual(docDownload.rawPayload,document);
  assert.match(String(docDownload.headers["content-disposition"]),/large.txt/);
  assert.equal((await api.inject({method:"POST",url:"/api/v1/attachments",headers:{"idempotency-key":"invalid-type"},payload:{name:"a.exe",mediaType:"application/octet-stream",data:"eA=="}})).statusCode,400);
  actor=bob;assert.equal((await api.inject({url:`/api/v1/attachments/${file.id}/download`})).statusCode,404);
  assert.equal((await api.inject({url:`/api/v1/attachments/${doc.id}/download`})).statusCode,404);
});
