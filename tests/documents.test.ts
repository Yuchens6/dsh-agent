import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { Context } from "@deepseek-ai/cordis";
import { ExecutionInput,type RunProgress } from "@dsh-agent/contracts";
import { NativeAttachments } from "../dsh-agent-chat/src/attachments.js";
import { ChatRepository } from "../dsh-agent-chat/src/repository.js";
import { processExecutor } from "../dsh-agent-runtime-dsh/src/executor.js";
import { withNativeAttachments } from "../dsh-agent-runtime-dsh/src/attachments.js";
import { AttachmentFileSystem,attachmentPath } from "../dsh-agent-runtime-dsh/src/attachment-fs.js";
import { definition } from "./workspace-catalog-helpers.js";
import { database,alice,bob,otherTenant,testBinding } from "./helpers.js";
import { messagesEncoder } from "./messages-fixture.js";
// @ts-expect-error Synthetic, valid binary document fixtures shared with JS tests.
import { docx,xlsx,pptx,pdf } from "./document-fixtures.mjs";

async function fixture(t:any){
  const {db,pg}=await database(),root=await mkdtemp(join(tmpdir(),"dsh-documents-"));
  t.after(async()=>{await pg.close();await rm(root,{recursive:true,force:true});});
  const service=new NativeAttachments(db,root),chat=new ChatRepository(db,testBinding);
  async function upload(name:string,bytes:Buffer){return service.upload(alice,{name,mediaType:"",data:bytes.toString("base64")},randomUUID());}
  async function start(file:Awaited<ReturnType<typeof upload>>){
    const started=await chat.start(alice,{title:"文档分析",content:"读取文档并给出证据",attachmentIds:[file.id]},randomUUID(),"trace");
    const context=await chat.executionContext(alice,started.session.id,started.message.id);
    return ExecutionInput.parse({runId:randomUUID(),capturedAt:new Date().toISOString(),context,definition:{...definition,tools:[],execution:{...definition.execution,maxTurns:4}}});
  }
  return {db,root,service,chat,upload,start};
}
async function model(t:any,args:Record<string,unknown>,tool:string|null="read_document"){
  const requests:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    assert.equal(req.url,"/v1/messages");const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
    const invoke=tool!==null && requests.length%2===1;
    const delta=invoke?{tool_calls:[{index:0,id:"read_"+requests.length,type:"function",function:{name:tool,arguments:JSON.stringify(args)}}]}:{content:"分析完成。"};
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.end(messagesEncoder()([{choices:[{delta,finish_reason:null}]},{choices:[{delta:{},finish_reason:invoke?"tool_calls":"stop"}],usage:{prompt_tokens:20,completion_tokens:10}}].map(v=>"data: "+JSON.stringify(v)+"\n\n").join("")));
  });server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  return {requests,url:"http://127.0.0.1:"+(server.address() as {port:number}).port};
}

test("超过原单文件上限：10 MiB 文本原生上传、下载及 DSH 读取末尾",async t=>{
  const f=await fixture(t),offset=10*1024*1024,bytes=Buffer.from("x".repeat(offset)+"LARGE-DOCUMENT-END");
  assert.equal(f.service.config().maxDocumentBytes,null);
  const file=await f.upload("large.txt",bytes),input=await f.start(file);
  assert.deepEqual(Buffer.from((await f.service.download(alice,file.id)).dataBase64,"base64"),bytes);
  const m=await model(t,{file_path:attachmentPath(file.id,file.file!.name),offset,length:100},"read_attachment_text");
  await processExecutor({apiKey:"test-key",baseUrl:m.url,maxToolCalls:2,attachmentRoot:f.root})(input,async()=>{throw Error();},AbortSignal.timeout(20000));
  assert.match(JSON.stringify(m.requests[1].messages),/LARGE-DOCUMENT-END/);
  assert.doesNotMatch(JSON.stringify(m.requests[1].messages),/"is_error":true/);
});

test("过期附件：真实 DSH 不读取原文，提示重新上传且对话继续",async t=>{
  const f=await fixture(t),file=await f.upload("expired.txt",Buffer.from("EXPIRED-PRIVATE-EVIDENCE")),input=await f.start(file);
  input.context.messages[0]!.attachments![0]!.expiresAt="2000-01-01T00:00:00.000Z";
  const before=JSON.stringify(input),m=await model(t,{},null);
  assert.equal(await processExecutor({apiKey:"test-key",baseUrl:m.url,maxToolCalls:2,attachmentRoot:f.root})(input,async()=>{throw Error();},AbortSignal.timeout(20000)),"分析完成。");
  assert.equal(JSON.stringify(input),before);
  const request=JSON.stringify(m.requests[0]);assert.match(request,/附件已过期/);
  assert.doesNotMatch(request,/EXPIRED-PRIVATE-EVIDENCE|read_attachment_text|\/attachments\//);
});
for(const [name,bytes,evidence] of [
  ["大文档.docx",docx(9*1024*1024),/中文文档内容/],
  ["合同.docx",docx(),/中文文档内容/],["预算.xlsx",xlsx(),/42/],["演示.pptx",pptx(),/演示结论/],["报告.pdf",pdf(),/DOCUMENT-EVIDENCE/],
  ["说明.txt",Buffer.from("文档证据\n第二行"),/文档证据/],["说明.md",Buffer.from("# 文档证据"),/文档证据/],
  ["数据.csv",Buffer.from("名称,金额\n示例,42"),/示例/],["数据.json",Buffer.from('{"证据":42}'),/证据/],
] as Array<[string,Buffer,RegExp]>)test(`通用文档：${name} 原生存储→真实 DSH 读取解析→模型工具结果`,async t=>{
  const f=await fixture(t),file=await f.upload(name,bytes),input=await f.start(file);
  assert.ok(file.file);assert.equal(file.image,undefined);
  assert.deepEqual(Buffer.from((await f.service.download(alice,file.id)).dataBase64,"base64"),bytes);
  const path=attachmentPath(file.id,file.file.name),text=/\.(txt|md|json)$/.test(name),progress:RunProgress[]=[];
  const m=await model(t,{file_path:path},text?"read_attachment_text":"read_document");
  const execute=processExecutor({apiKey:"test-key",baseUrl:m.url,maxToolCalls:4,attachmentRoot:f.root});
  assert.equal(await execute(input,async()=>{throw Error("Remote tools must not be called");},AbortSignal.timeout(20000),undefined,async r=>{progress.push(r);}),"分析完成。");
  assert.equal(m.requests.length,2);assert.ok(JSON.stringify(m.requests[0]).includes(path));
  const results=JSON.stringify(m.requests[1].messages);
  assert.match(results,evidence);assert.doesNotMatch(results,/"is_error":true/);
  assert.ok(progress.some(r=>r.kind==="tool"&&r.tool==="attachment.read"));
  assert.doesNotMatch(JSON.stringify(m.requests),/dsh-documents-|file:\/\/|run_code|workspace_write/);
});

test("文档授权：幂等、跨用户拒绝、同用户其他会话附件不可读、任意宿主路径及写入拒绝",async t=>{
  const f=await fixture(t),bytes=docx(),data={name:"中文.docx",mediaType:"",data:bytes.toString("base64")};
  const first=await f.service.upload(alice,data,"document-retry");assert.deepEqual(await f.service.upload(alice,data,"document-retry"),first);
  await assert.rejects(f.service.upload(alice,{...data,name:"其他.docx"},"document-retry"),{code:"IDEMPOTENCY_CONFLICT"});
  for(const actor of [bob,otherTenant]){
    await assert.rejects(f.service.download(actor,first.id),{code:"NOT_FOUND"});
    await assert.rejects(f.chat.start(actor,{title:"other",content:"read",attachmentIds:[first.id]},randomUUID(),"trace"),{code:"NOT_FOUND"});
  }
  const input=await f.start(first),other=await f.upload("未发送.txt",Buffer.from("DO_NOT_READ"));
  await withNativeAttachments(f.root,input.context.attachmentScope!,async services=>{
    const ctx=new Context();try{
      await ctx.plugin(AttachmentFileSystem,{input,store:services.store});
      for(const path of [".env","C:\\Users\\private.txt","/etc/passwd","/attachments/../.env",attachmentPath(other.id,other.file!.name)])await assert.rejects(ctx.fs.resolve(path));
      assert.equal(ctx.fs.processPathFromHostPath("C:\\private.txt"),undefined);
      const target=await ctx.fs.resolve(attachmentPath(first.id,first.file!.name));
      await assert.rejects(ctx.fs.writeText(target,"tamper"),/read-only/);
      await assert.rejects(ctx.fs.readBytes(target,undefined,1),/limit/);
      await assert.rejects(ctx.fs.readBytes(target,AbortSignal.abort(),Number.MAX_SAFE_INTEGER));
    }finally{await ctx.fiber.dispose();}
  });
  const stored=await f.chat.attachments(alice,input.context.sessionId,100);assert.equal(stored.items.length,1);assert.equal(stored.items[0]!.file!.name,first.file!.name);
  for(const data of [{name:"x.exe",mediaType:"",data:"eA=="},{name:"../x.pdf",mediaType:"",data:"eA=="},{name:"x.txt",mediaType:"",data:"invalid%"}])await assert.rejects(f.service.upload(alice,data,randomUUID()));
});

for(const [label,bytes,error] of [["损坏 PDF",Buffer.from("not a pdf"),/error|invalid|malformed|PDF/i],["扫描 PDF",pdf(true),/OCR|extractable|scanned/i]] as Array<[string,Buffer,RegExp]>)test(`文档解析失败可感知：${label}`,async t=>{
  const f=await fixture(t),file=await f.upload("document.pdf",bytes),input=await f.start(file);
  const m=await model(t,{file_path:attachmentPath(file.id,file.file!.name)});
  await processExecutor({apiKey:"test-key",baseUrl:m.url,maxToolCalls:2,attachmentRoot:f.root})(input,async()=>{throw Error();},AbortSignal.timeout(20000));
  assert.match(JSON.stringify(m.requests[1].messages),/"is_error":true/);assert.match(JSON.stringify(m.requests[1].messages),error);
});

test("原生工作流文档读取及历史复用：文本模型跨步骤、跨消息按需读取同一附件",async t=>{
  const f=await fixture(t),file=await f.upload("history.txt",Buffer.from("HISTORY-EVIDENCE")),input=await f.start(file);
  input.definition.workflow={steps:[{id:"read",instructions:"Read attached file",maxTurns:2,tools:[]}]};
  const m=await model(t,{file_path:attachmentPath(file.id,file.file!.name)},"read_attachment_text");
  const execute=processExecutor({apiKey:"test-key",baseUrl:m.url,maxToolCalls:2,attachmentRoot:f.root});
  await execute(input,async()=>{throw Error();},AbortSignal.timeout(20000));
  const current=input.context.messages.at(-1)!;
  input.context.messages.push({...current,id:randomUUID(),role:"assistant",content:"已读取。",attachments:[]});
  input.context.messageId=randomUUID();input.context.messages.push({...current,id:input.context.messageId,content:"再读一次。",attachments:[]});
  await execute(input,async()=>{throw Error();},AbortSignal.timeout(20000));
  assert.equal(m.requests.length,4);assert.match(JSON.stringify(m.requests[3].messages),/HISTORY-EVIDENCE/);
});

test("文本分页：长文保留后续内容、Unicode 字符不拆分、错误偏移可感知",async t=>{
  const f=await fixture(t),file=await f.upload("long.txt",Buffer.from("a".repeat(15999)+"😀TAIL-EVIDENCE")),input=await f.start(file);
  for(const [offset,length,evidence,isError] of [[15999,1,/😀/,false],[16001,100,/TAIL-EVIDENCE/,false],[16000,1,/Offset splits a Unicode character/,true]] as const){
    const m=await model(t,{file_path:attachmentPath(file.id,file.file!.name),offset,length},"read_attachment_text");
    await processExecutor({apiKey:"test-key",baseUrl:m.url,maxToolCalls:2,attachmentRoot:f.root})(input,async()=>{throw Error();},AbortSignal.timeout(20000));
    const result=JSON.stringify(m.requests[1].messages);
    assert.match(result,evidence);assert.equal(result.includes('"is_error":true'),isError);
  }
});

test("PDF 分页：指定页面读取，越界页码返回工具错误",async t=>{
  const f=await fixture(t),file=await f.upload("pages.pdf",pdf()),input=await f.start(file);
  for(const pages of ["1","2"]){
    const m=await model(t,{file_path:attachmentPath(file.id,file.file!.name),pages});
    await processExecutor({apiKey:"test-key",baseUrl:m.url,maxToolCalls:2,attachmentRoot:f.root})(input,async()=>{throw Error();},AbortSignal.timeout(20000));
    const result=JSON.stringify(m.requests[1].messages);
    if(pages==="1")assert.match(result,/DOCUMENT-EVIDENCE/);
    assert.equal(result.includes('"is_error":true'),pages==="2");
  }
});
