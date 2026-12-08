import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as nextTick } from "node:timers/promises";
import { SignJWT } from "jose";
import { AgentToolCall, PresentationExport, PresentationJobInput, PresentationProgress, PPTX_MEDIA_TYPE, type WorkspaceAuthorization } from "@dsh-agent/contracts";
import { PresentationJobs } from "../dsh-agent-presentation/src/jobs.js";
import { createPresentationApp } from "../dsh-agent-presentation/src/app.js";
import { isolatedRenderer } from "../dsh-agent-presentation/src/runner.js";
import { presentationClient } from "../dsh-agent-workspace/src/presentation.js";
import { WorkspaceRepository } from "../dsh-agent-workspace/src/repository.js";
import { WorkspaceError } from "../dsh-agent-workspace/src/errors.js";
import { createWorkspaceApp } from "../dsh-agent-workspace/src/app.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { serviceClient } from "../dsh-agent-api/src/chat-client.js";
import { serviceVerifier } from "../dsh-agent-workspace/src/auth.js";
import { serviceDatabase, MemoryBlobs, serviceSecrets } from "./workspace-catalog-helpers.js";
import { alice, bob, otherTenant } from "./helpers.js";

const rendererSecret="test-only-presentation-service-secret-32";
// Wire/storage fixture only: deliberately NOT a real PPTX. Real conversion is separately opt-in.
const fixtureBytes=Buffer.from("504b030466616b652d70707478","hex");
const exportInput=()=>PresentationExport.parse({slides:[{path:"slides/one.html",version:randomUUID()}],outputPath:"演示文稿.pptx",expectedVersion:null,acceptUnreviewedDraft:true});
const jobInput=()=>PresentationJobInput.parse({scope:{workspaceId:randomUUID(),runId:randomUUID(),attempt:1,leaseId:randomUUID()},input:exportInput(),html:["<html><body><p>测试</p></body></html>"]});

test("PPTAgent 协议：只接受版本化工作区文件，不接受 shell、URL、假审批或路径越界",()=>{
  const input=exportInput(); assert.equal(AgentToolCall.parse({tool:"presentation.export",arguments:input}).tool,"presentation.export");
  for(const extra of [{command:"id"},{workspaceId:randomUUID()},{url:"http://host"},{reviewPassed:true},{acceptUnreviewedDraft:false},{outputPath:"../a.pptx"}])
    assert.equal(PresentationExport.safeParse({...input,...extra}).success,false);
  assert.equal(PresentationJobInput.safeParse({...jobInput(),html:[]}).success,false);
  assert.equal(PresentationJobInput.safeParse({...jobInput(),html:["中".repeat(30_000)]}).success,false);
});

test("PPTAgent 队列：容量、并发、租约失效、跨运行访问和完成回收",async()=>{
  let now=0,active=0,max=0;
  const releases:Array<()=>void>=[];
  const jobs=new PresentationJobs(async(_input,signal)=>{active++;max=Math.max(max,active);
    try { await new Promise<void>((resolve,reject)=>{releases.push(resolve);signal.addEventListener("abort",()=>reject(new Error("aborted")),{once:true});});return fixtureBytes; }
    finally{active--;}
  },{concurrency:1,capacity:2,deadlineMs:100,leaseMs:30,retentionMs:50},()=>now);
  const a=jobInput(),b=jobInput(); const first=jobs.start(a),second=jobs.start(b);await nextTick();
  assert.equal(first.state,"running");assert.equal(second.state,"queued");assert.equal(max,1);
  assert.throws(()=>jobs.start(jobInput()),/PRESENTATION_BUSY/);
  assert.throws(()=>jobs.poll({scope:b.scope,jobId:first.jobId}),/NOT_FOUND/);
  now=20;jobs.poll({scope:b.scope,jobId:second.jobId});
  now=31;jobs.sweep();await nextTick();
  assert.equal(jobs.poll({scope:a.scope,jobId:first.jobId}).state,"failed");assert.equal(max,1);
  releases.at(-1)!();await nextTick();
  assert.equal(jobs.poll({scope:b.scope,jobId:second.jobId}).state,"ready");
  now=82;jobs.sweep();assert.equal(jobs.metrics().retained,0);jobs.close();
});

test("PPTAgent 服务：签发者、受众、有效期及错误信息脱敏",async t=>{
  const jobs=new PresentationJobs(async()=>{throw new Error("secret-prompt-private-path");});
  const app=createPresentationApp({jobs,secret:rendererSecret,ready:async()=>{}});t.after(()=>app.close());
  const payload=jobInput();assert.equal((await app.inject({method:"POST",url:"/internal/v1/jobs",payload})).statusCode,401);
  const token=async(issuer="dsh-agent-workspace",audience="dsh-agent-presentation",exp="30s")=>new SignJWT({}).setProtectedHeader({alg:"HS256"}).setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime(exp).sign(new TextEncoder().encode(rendererSecret));
  for(const value of [await token("wrong"),await token(undefined,"wrong"),await token(undefined,undefined,"1h"),await token(undefined,undefined,"-1s")])
    assert.equal((await app.inject({method:"POST",url:"/internal/v1/jobs",payload,headers:{authorization:"Bearer "+value}})).statusCode,401);
  const headers={authorization:"Bearer "+await token()};
  const start=await app.inject({method:"POST",url:"/internal/v1/jobs",payload,headers});assert.equal(start.statusCode,202);await nextTick();
  const failed=await app.inject({method:"POST",url:"/internal/v1/jobs/poll",headers,payload:{scope:payload.scope,jobId:start.json().jobId}});
  assert.equal(failed.json().state,"failed");assert.doesNotMatch(failed.body,/secret-prompt/);
});

test("PPTAgent 集成：版本源文件 → JWT 异步服务 → 幂等保存 → 鉴权下载及租户隔离",async t=>{
  const {db,pg}=await serviceDatabase("workspace");t.after(()=>pg.close());
  const blobs=new MemoryBlobs(),repo=new WorkspaceRepository(db,blobs),owned=await repo.ensure(alice);
  const source=await repo.write(alice,owned.id,{path:"slides/one.html",expectedVersion:null,content:"<html><body><p>测试</p></body></html>"});
  const jobs=new PresentationJobs(async input=>{assert.equal(input.html[0],"<html><body><p>测试</p></body></html>");return fixtureBytes;});
  const renderer=createPresentationApp({jobs,secret:rendererSecret,ready:async()=>{}});t.after(()=>renderer.close());
  const rendererUrl=await renderer.listen({host:"127.0.0.1",port:0});
  const authorization:WorkspaceAuthorization={actor:alice,workspaceId:owned.id,sessionId:randomUUID(),runId:randomUUID(),attempt:1,leaseId:randomUUID(),workerId:"test-worker",tool:"presentation.export",leaseExpiresAt:new Date(Date.now()+30_000).toISOString()};
  let allowed=true;
  const workspace=createWorkspaceApp({repository:repo,authenticate:serviceVerifier({api:serviceSecrets.apiWorkspace,chat:serviceSecrets.chatWorkspace}),
    authorizeExecution:async(_header,tool)=>{if(!allowed)throw new WorkspaceError(409,"LEASE_LOST");return{...authorization,tool};},
    presentation:presentationClient(rendererUrl,rendererSecret),ready:async()=>{}});t.after(()=>workspace.close());
  const workspaceUrl=await workspace.listen({host:"127.0.0.1",port:0});
  const call=(payload:Record<string,unknown>)=>workspace.inject({method:"POST",url:"/execution/v1/presentation",payload});
  const input={...exportInput(),slides:[{path:source.path,version:source.version}]};
  const stale=await call({action:"start",input:{...input,slides:[{path:source.path,version:randomUUID()}]}});assert.equal(stale.statusCode,409);
  const start=await call({action:"start",input});assert.equal(start.statusCode,200,start.body);const jobId=start.json().jobId;await nextTick();
  const finished=await call({action:"poll",jobId});assert.equal(finished.statusCode,200,finished.body);
  const progress=PresentationProgress.parse(finished.json());assert.equal(progress.state,"succeeded");if(progress.state!=="succeeded")throw new Error();
  assert.equal(progress.result.quality,"unreviewed-draft");assert.equal(progress.result.file.mediaType,PPTX_MEDIA_TYPE);
  const puts=blobs.puts;
  assert.deepEqual((await call({action:"poll",jobId})).json(),progress);assert.equal(blobs.puts,puts);
  const tree=await repo.sessionFiles(alice,owned.id,authorization.sessionId,{limit:20});
  assert.equal(tree.items.length,1);assert.equal(tree.items[0]!.current!.version,progress.result.file.version);
  allowed=false;assert.equal((await call({action:"poll",jobId})).statusCode,409);allowed=true;
  const api=createApiApp({authenticate:async header=>header==="bob"?bob:header==="other"?otherTenant:alice,
    chat:async()=>{throw new Error("Unused");},workspace:serviceClient(workspaceUrl,serviceSecrets.apiWorkspace,"dsh-agent-workspace")});t.after(()=>api.close());
  const url=`/api/v1/workspaces/${owned.id}/download?path=${encodeURIComponent(input.outputPath)}&version=${progress.result.file.version}`;
  const download=await api.inject(url);assert.equal(download.statusCode,200,download.body);assert.deepEqual(download.rawPayload,fixtureBytes);
  assert.match(String(download.headers["content-disposition"]),/^attachment;/);assert.equal(download.headers["content-type"],PPTX_MEDIA_TYPE);assert.equal(download.headers["cache-control"],"no-store");
  for(const actor of ["bob","other"])assert.equal((await api.inject({url,headers:{authorization:actor}})).statusCode,404);
  assert.equal((await api.inject(url.replace(progress.result.file.version,randomUUID()))).statusCode,404);
  await assert.rejects(repo.read(alice,owned.id,input.outputPath),/INVALID_REQUEST/);
  assert.equal((await repo.get(alice,owned.id)).fileCount,2);
});

test("PPTAgent 写入：上传后取消不发布、覆盖冲突、二进制上限与工作区额度",async t=>{
  const {db,pg}=await serviceDatabase("workspace");t.after(()=>pg.close());const blobs=new MemoryBlobs();
  const repo=new WorkspaceRepository(db,blobs),owned=await repo.ensure(alice),job=randomUUID();let calls=0;
  await assert.rejects(repo.writePresentation(alice,owned.id,"answer.pptx",null,fixtureBytes,job,"scope",async()=>{if(++calls===2)throw new Error("canceled");}),/canceled/);
  assert.equal((await repo.get(alice,owned.id)).fileCount,0);
  const saved=await repo.writePresentation(alice,owned.id,"answer.pptx",null,fixtureBytes,randomUUID(),"scope",async()=>{});
  await assert.rejects(repo.writePresentation(alice,owned.id,"answer.pptx",null,fixtureBytes,randomUUID(),"scope",async()=>{}),/VERSION_CONFLICT/);
  await assert.rejects(repo.writePresentation(alice,owned.id,"tiny.pptx",null,Buffer.from([1]),randomUUID(),"scope",async()=>{}),/INVALID_REQUEST/);
  const tight=new WorkspaceRepository(db,blobs,{fileBytes:65536,workspaceBytes:fixtureBytes.length,stagingBytes:1024,files:5});
  await assert.rejects(tight.writePresentation(alice,owned.id,"second.pptx",null,fixtureBytes,randomUUID(),"scope",async()=>{}),/QUOTA_EXCEEDED/);
  await repo.delete(alice,owned.id,"answer.pptx",saved.version);
  await assert.rejects(repo.download(alice,owned.id,"answer.pptx",saved.version),/NOT_FOUND/);
});

test("PPTAgent：默认不接服务、无平台原生命令执行回退",async t=>{
  if(process.platform!=="linux")assert.throws(()=>isolatedRenderer("/opt/dsh-pptagent-test","/var/lib/dsh-presentation/jobs"),/Linux/);
  const {db,pg}=await serviceDatabase("workspace");t.after(()=>pg.close());const repo=new WorkspaceRepository(db,new MemoryBlobs()),owned=await repo.ensure(alice);
  const app=createWorkspaceApp({repository:repo,authenticate:async()=>({actor:alice,service:"dsh-agent-api"}),ready:async()=>{},
    authorizeExecution:async(_header,tool)=>({tool,actor:alice,workspaceId:owned.id,sessionId:randomUUID(),runId:randomUUID(),attempt:1,leaseId:randomUUID(),workerId:"a",leaseExpiresAt:new Date(Date.now()+30000).toISOString()})});t.after(()=>app.close());
  assert.equal((await app.inject({method:"POST",url:"/execution/v1/presentation",payload:{action:"start",input:exportInput()}})).statusCode,503);
});

test("PPTAgent 真实 Linux 渲染（显式启用；不调用模型）",{skip:process.env.PPTAGENT_LIVE_TEST!=="true"},async()=>{
  const runner=isolatedRenderer(process.env.PPTAGENT_RUNTIME!,"/var/lib/dsh-presentation/jobs");
  const input=jobInput();input.html=["<!DOCTYPE html><html><head><style>body{margin:0;width:1280px;height:720px;background:#fff}h1{font-size:48px;margin:60px;color:#111}</style></head><body><h1>DSH PPTAgent smoke test</h1></body></html>"];
  const bytes=await runner.render(input,AbortSignal.timeout(180000));assert.ok(bytes.length>1000);assert.equal(bytes.readUInt32LE(0),0x04034b50);
});
