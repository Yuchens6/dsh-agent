import test from "node:test";
import assert from "node:assert/strict";
import { uploadImage,attachmentIds,attachmentLink,attachmentRetentionHint } from "../dsh-agent-web/public/attachments.mjs";
import { conversationDraft,submitFirstMessage } from "../dsh-agent-web/public/conversation.mjs";
import { downloadAttachment } from "../dsh-agent-web/public/downloads.mjs";

test("附件过期界面：保留时长、已过期标记及下载错误",async()=>{
  assert.match(attachmentRetentionHint(0),/未启用/);assert.match(attachmentRetentionHint(60),/60 秒/);
  const ref={id:"00000000-0000-4000-8000-000000000001",file:{name:"old.txt",bytes:1},expiresAt:"2000-01-01T00:00:00.000Z"};
  const link=attachmentLink(label=>({label}),ref);assert.equal(link.disabled,true);assert.match(link.label,/已过期/);assert.match(link.title,/2000/);
  await assert.rejects(downloadAttachment(ref,{fetchImpl:async()=>new Response("",{status:410})}),/过期/);
});

test("前端文档：无 MIME 类型按扩展名上传，原文件名下载及容量拒绝",async()=>{
  const config={enabled:true,maxFileBytes:4*1024*1024,maxDocumentBytes:8*1024*1024,documentExtensions:["docx"],mediaTypes:[]};
  const bytes=new Uint8Array([0,1,2,3]),file=new File([bytes],"中文.DOCX");
  let saved;
  await uploadImage(file,async(_path,_method,body)=>{assert.equal(body.mediaType,"");assert.equal(body.name,file.name);assert.equal(body.data,"AAECAw==");return {};},"document-key",config);
  await downloadAttachment({id:"00000000-0000-4000-8000-000000000001",file:{name:file.name,bytes:4}},{fetchImpl:async()=>new Response(bytes,{headers:{"content-disposition":"attachment"}}),save:(blob,name)=>{saved={blob,name};}});
  assert.equal(saved.name,file.name);assert.deepEqual(new Uint8Array(await saved.blob.arrayBuffer()),bytes);
  await assert.rejects(uploadImage(new File([new Uint8Array(8*1024*1024+1)],"x.docx"),()=>{throw Error();},"key",config),/大小限制/);
});
test("前端附件：格式和容量校验、原始字节传输、未完成上传禁止发送",async()=>{
  const config={enabled:true,maxFileBytes:4*1024*1024,mediaTypes:["image/png"]};let called=0;
  const file=new File([new Uint8Array([1,2,3])],"图片.png",{type:"image/png"});
  const result=await uploadImage(file,async(path,method,body,key)=>{called++;assert.equal(path,"/attachments");assert.equal(method,"POST");assert.equal(body.data,"AQID");assert.equal(key,"stable-key");return{id:"one"};},"stable-key",config);
  assert.equal(result.id,"one");assert.equal(called,1);
  await assert.rejects(uploadImage(new File(["pdf"],"a.pdf",{type:"application/pdf"}),()=>{throw Error("must not call");},"key",config),/文件类型不支持/);
  await assert.rejects(uploadImage(file,()=>{},"key",{...config,enabled:false}),/尚未启用/);
  assert.throws(()=>attachmentIds({items:[{busy:true}]}),/等待/);
  assert.deepEqual(attachmentIds({items:[{uploaded:result}]}),["one"]);
});

test("文档不设上限：前端上传与下载超过原 8 MiB 限制，仍校验下载完整性",async()=>{
  const bytes=new Uint8Array(10*1024*1024),file=new File([bytes],"large.txt"),config={enabled:true,maxFileBytes:4*1024*1024,maxDocumentBytes:null,documentExtensions:["txt"]};
  let uploaded=false,saved=false;
  await uploadImage(file,async(_path,_method,body)=>{assert.equal(atob(body.data).length,bytes.length);uploaded=true;return {};},"large-document",config);
  const attachment={id:"00000000-0000-4000-8000-000000000001",file:{name:file.name,bytes:bytes.length}};
  await downloadAttachment(attachment,{fetchImpl:async()=>new Response(bytes,{headers:{"content-disposition":"attachment"}}),save:(blob,name)=>{assert.equal(blob.size,bytes.length);assert.equal(name,file.name);saved=true;}});
  assert.ok(uploaded&&saved);
  await assert.rejects(downloadAttachment(attachment,{fetchImpl:async()=>new Response(new Uint8Array(bytes.length+1),{headers:{"content-disposition":"attachment"}}),save:()=>{throw Error("must not save");}}),/大小限制/);
});
test("前端附件：首次消息的不确定重试冻结附件和幂等键",async()=>{
  const draft=conversationDraft({id:"vision",version:1,name:"视觉"}),calls=[];
  const api=async(...args)=>{calls.push(args);if(calls.length===1)throw Error("connection lost");return{session:{id:"one"}};};
  await assert.rejects(submitFirstMessage(draft,"分析",api,32000,["one"]),/lost/);
  await assert.rejects(submitFirstMessage(draft,"分析",api,32000,["two"]),/上次发送/);
  await submitFirstMessage(draft,"分析",api,32000,["one"]);
  assert.deepEqual(calls[0],calls[1]);assert.deepEqual(calls[0][2].attachmentIds,["one"]);
});
