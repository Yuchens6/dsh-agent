import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp,readFile,mkdir,symlink,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { resolve,join } from "node:path";
import { randomUUID,createHash } from "node:crypto";
import { Context } from "@deepseek-ai/cordis";
import LocalAttachmentStore from "@deepseek-ai/dsh-attachment-local";
import { setTimeout as delay } from "node:timers/promises";
import { AgentDefinition,PptWorkflow, type WorkspaceAuthorization } from "@dsh-agent/contracts";
import { pptWorkflowService,safeWorkflowPath } from "../dsh-agent-workspace/src/ppt-workflow.js";
import { WorkspaceRepository } from "../dsh-agent-workspace/src/repository.js";
import { serviceDatabase,MemoryBlobs } from "./workspace-catalog-helpers.js";
import { alice,bob } from "./helpers.js";
import { renderPresentation } from "../dsh-agent-ppt/src/render.js";
import { PresentationDeck } from "@dsh-agent/contracts";
import { imageProvider } from "../dsh-agent-runtime-dsh/src/image-provider.js";

test("PPT workflow: independent definition and traversal rejection",async()=>{
  const definition=AgentDefinition.parse(JSON.parse(await readFile("dsh-agent-catalog/definitions/ppt-workflow-agent.v1.json","utf8")));
  assert.equal(definition.id,"ppt-workflow-agent");assert.ok(definition.tools.includes("ppt.workflow"));
  assert.ok(!definition.tools.includes("presentation.create"));
  const v3=AgentDefinition.parse(JSON.parse(await readFile("dsh-agent-catalog/definitions/ppt-workflow-agent.v3.json","utf8")));
  assert.equal(v3.version,3);assert.ok(v3.systemPrompt.includes("command=design"));
  assert.ok(v3.systemPrompt.includes("image_generate.references"));
  const current=AgentDefinition.parse(JSON.parse(await readFile("dsh-agent-catalog/definitions/ppt-workflow-agent.v4.json","utf8")));
  assert.equal(current.version,4);
  assert.ok(current.systemPrompt.includes("ppt-design/v2"));
  assert.ok(current.systemPrompt.includes("visualMetaphor"));
  assert.ok(current.systemPrompt.includes("focalZones"));
  assert.ok(current.systemPrompt.includes("composition"));
  assert.ok(current.systemPrompt.includes("continuous-flow"));
  assert.ok(current.systemPrompt.includes("focal-callout"));
  assert.ok(current.systemPrompt.includes("split-left-stage"));
  assert.ok(current.systemPrompt.includes("wordmark"));
  assert.ok(current.systemPrompt.includes("image_generate.references"));
  assert.ok(!current.systemPrompt.includes("宣纸"));
  assert.ok(!current.systemPrompt.includes("山水手卷"));
  assert.ok(!current.systemPrompt.includes("Campbell Biology"));
  assert.equal(PptWorkflow.parse({operation:"run",command:"design",args:["status"]}).command,"design");
  const dir=await mkdtemp(join(tmpdir(),"ppt-path-"));
  try{await assert.rejects(()=>safeWorkflowPath(dir,"../outside"));
    await mkdir(join(dir,"inner"));await symlink(join(dir,"inner"),join(dir,"link"),"junction");
    await assert.rejects(()=>safeWorkflowPath(dir,"link/data.json"));
  }finally{await rm(dir,{recursive:true,force:true});}
});

const workflowPython=process.env.PPT_WORKFLOW_TEST_PYTHON??resolve(".tools/ppt-workflow/venv/Scripts/python.exe");
test("PPT workflow: real Python checkpoints, approval guard, scope isolation and recovery",{timeout:180000,skip:existsSync(workflowPython)?false:"Install the workflow runtime or set PPT_WORKFLOW_TEST_PYTHON"},async()=>{
  const directory=await mkdtemp(join(tmpdir(),"ppt-workflow-"));
  const config={source:resolve("PPT-Workflow"),root:join(directory,"projects"),attachmentRoot:join(directory,"attachments"),python:workflowPython};
  const repository={} as WorkspaceRepository;
  let service=pptWorkflowService(config,repository);
  const scope:WorkspaceAuthorization={actor:{tenantId:"test",uid:"alice",roles:[]},workspaceId:randomUUID(),sessionId:randomUUID(),runId:randomUUID(),workerId:"worker",attempt:1,leaseId:randomUUID(),leaseExpiresAt:new Date(Date.now()+180000).toISOString(),tool:"ppt.workflow"};
  async function call(input:unknown,actor=scope){
    let progress=await service.exchange({input:PptWorkflow.parse(input)},actor,async()=>{});
    while(progress.state==="running"){await delay(20);progress=await service.exchange({jobId:progress.jobId},actor,async()=>{});}
    return progress.result!;
  }
  try{
    const ctx=new Context(),attachmentId=randomUUID();
    try{
      await ctx.plugin(LocalAttachmentStore,{dshHome:join(config.attachmentRoot,createHash("sha256").update(JSON.stringify([scope.actor.tenantId,scope.actor.uid])).digest("hex"))});
      const file=await (ctx.attachments as LocalAttachmentStore).saveFile({data:Buffer.from("原始教学材料：缓存键和值。"),name:"source.txt"});
      scope.workflowAttachments=[{id:attachmentId,file,mediaType:"text/plain",expiresAt:null}];
      assert.equal((await call({operation:"import",path:"inbox/source.txt",attachmentId:randomUUID()})).ok,false);
      assert.equal((await call({operation:"import",path:"inbox/source.txt",attachmentId})).ok,true);
      assert.equal((await call({operation:"read",path:"inbox/source.txt"})).data,"原始教学材料：缓存键和值。");
      scope.workflowAttachments[0]!.expiresAt=new Date(0).toISOString();
      assert.equal((await call({operation:"import",path:"inbox/expired.txt",attachmentId})).ok,false);
    }finally{await ctx.fiber.dispose();}
    assert.equal((await call({operation:"write",path:"workflow_state.json",content:"{}"})).ok,false);
    assert.equal((await call({operation:"write",path:"inbox/bad.json",content:'{"source":"../../secret"}'})).ok,false);
    assert.equal((await call({operation:"write",path:"inbox/requirements.json",content:JSON.stringify({topic:"KV Cache",audience:"本科生",language:"中文",page_count:2})})).ok,true);
    const started=await call({operation:"run",command:"workflow",args:["start-content","--requirements","inbox/requirements.json","--source","inbox/source.txt","--text","KV Cache 缓存历史 token 的键和值，减少重复计算。"]});
    assert.equal(started.ok,true,JSON.stringify(started));
    const checkpoint=started.data as {stage:string;input_fingerprint:string};assert.equal(checkpoint.stage,"awaiting_outline");
    const draft={analysis:{audience:"本科生",language:"中文",thesis:"理解 KV Cache",narrative:"概念然后总结",content_selection:"保留核心概念",evidence_gaps:["尚未提供实验数据"]},pages:["概念","总结"].map(title=>({section:"教学",title,purpose:"理解原理",core_claim:"讨论缓存的"+title,points:["讨论输入资料中的缓存机制"],logic:"先概念再总结",density:"low",facts:[],source_block_ids:[],asset_ids:[]}))};
    assert.equal((await call({operation:"write",path:"inbox/outline.json",content:JSON.stringify(draft)})).ok,true);
    const recorded=await call({operation:"run",command:"workflow",args:["record-outline","--draft","inbox/outline.json","--input-fingerprint",checkpoint.input_fingerprint]});
    assert.equal(recorded.ok,true,JSON.stringify(recorded));
    const state=await call({operation:"read",path:"workflow_state.json"});
    const saved=JSON.parse(state.data as string);const fingerprint=saved.content_review.outlines.at(-1).fingerprint;
    const approval={operation:"run",command:"workflow",args:["approve-outline","--outline-fingerprint",fingerprint,"--user-confirmed"]};
    assert.equal((await call(approval)).ok,false);
    scope.confirmedFingerprints=[fingerprint];
    const approved=await call(approval);assert.equal(approved.ok,true,JSON.stringify(approved));
    assert.equal((approved.data as {stage:string}).stage,"awaiting_content_detail");
    assert.equal((await call({operation:"run",command:"workflow",args:["import-content","--source","../../secret"]})).ok,false);
    assert.equal((await call({operation:"read",path:"workflow_state.json"},{...scope,sessionId:randomUUID()})).ok,false);
    service.close();service=pptWorkflowService(config,repository);
    const restored=await call({operation:"run",command:"workflow",args:["advance"]});
    assert.equal(restored.ok,true,JSON.stringify(restored));assert.equal((restored.data as {stage:string}).stage,"awaiting_content_detail");
    const designProject="design-test";
    const design={format:"ppt-design/v1",style:"minimal ink",pages:[{id:"P01",elements:[{id:"title",type:"text",box:[100,100,1000,180],text:"Native text",font:"Arial",fontSize:60}]}]};
    assert.equal((await call({project:designProject,operation:"write",path:"inbox/design.json",content:JSON.stringify(design)})).ok,true);
    const planned=await call({project:designProject,operation:"run",command:"design",args:["plan","--spec","inbox/design.json"]});
    assert.equal(planned.ok,true,JSON.stringify(planned));
    const designHash=(planned.data as {fingerprint:string}).fingerprint;
    const approveDesign={project:designProject,operation:"run",command:"design",args:["approve-design","--fingerprint",designHash,"--user-confirmed"]};
    assert.equal((await call(approveDesign)).ok,false);
    scope.confirmedFingerprints=[designHash];assert.equal((await call(approveDesign)).ok,true);
    const bad={project:designProject,operation:"run",command:"design",args:["claim","--id","missing"]};
    for(let i=0;i<3;i++)assert.equal((await call(bad)).ok,false);
    assert.match((await call(bad)).error!,/REPEATED_FAILURE/);
    await call({project:designProject,operation:"write",path:"inbox/design.json",content:JSON.stringify(design)});
    assert.match((await call(bad)).error!,/REPEATED_FAILURE/);
    await call({project:designProject,operation:"write",path:"inbox/note.txt",content:"dependency corrected"});
    assert.doesNotMatch((await call(bad)).error!,/REPEATED_FAILURE/);
    assert.equal((await call({project:designProject,operation:"run",command:"design",args:["status"]})).ok,true);
    const referenced={...design,visualReference:{assetId:"cover"},pages:design.pages.map(page=>({...page,backgroundImage:{assetId:"cover",prompt:"ink landscape with quiet left text area"}}))};
    assert.equal((await call({project:designProject,operation:"write",path:"inbox/design.json",content:JSON.stringify(referenced)})).ok,true);
    const revised=await call({project:designProject,operation:"run",command:"design",args:["plan","--spec","inbox/design.json"]});
    assert.equal(revised.ok,true,JSON.stringify(revised));
    const revisedHash=(revised.data as {fingerprint:string}).fingerprint;scope.confirmedFingerprints=[revisedHash];
    assert.equal((await call({project:designProject,operation:"run",command:"design",args:["approve-design","--fingerprint",revisedHash,"--user-confirmed"]})).ok,true);
    const claimed=await call({project:designProject,operation:"run",command:"design",args:["claim","--id","cover"]});
    assert.equal(claimed.ok,true,JSON.stringify(claimed));
    const task=claimed.data as {purpose:string;references:{role:string;path:string}[]};
    assert.equal(task.purpose,"slide-background");assert.equal(task.references[0]!.role,"layout");
    assert.match(task.references[0]!.path,/design\/layouts\/.+\/P01.png/);

    const v2Project="design-v2-test";
    const invalidV2={
      format:"ppt-design/v2",
      style:"Song dynasty ink wash on Xuan paper",
      visualReference:{assetId:"cover"},
      pages:[{
        id:"P01",
        visualMetaphor:"军帐烛火下的竹简奏章与羽扇",
        backgroundImage:{assetId:"cover",prompt:"Candlelit military tent desk"},
        elements:[{id:"title",type:"text",box:[120,200,800,160],text:"出师表",font:"Microsoft YaHei",fontSize:88}]
      }]
    };
    assert.equal((await call({project:v2Project,operation:"write",path:"inbox/design.json",content:JSON.stringify(invalidV2)})).ok,true);
    const rejectedV2=await call({project:v2Project,operation:"run",command:"design",args:["plan","--spec","inbox/design.json"]});
    assert.equal(rejectedV2.ok,false);
    assert.match(rejectedV2.error??"",/composition/);

    const validV2={
      ...invalidV2,
      pages:[{
        ...invalidV2.pages[0]!,
        composition:"split-right-stage",
        focalZones:[{id:"hero",box:[1040,120,760,840],subject:"Candlelit desk with bamboo slips and feather fan",anchorTextId:"title"}],
        elements:[
          {id:"title",type:"wordmark",assetId:"title-wm",box:[120,200,620,170],text:"出师表",stylePrompt:"Song ink brush calligraphy"},
          {id:"sub",type:"text",box:[120,420,760,140],text:"建兴五年北伐奏章",font:"Microsoft YaHei",fontSize:40}
        ]
      }]
    };
    assert.equal((await call({project:v2Project,operation:"write",path:"inbox/design.json",content:JSON.stringify(validV2)})).ok,true);
    const plannedV2=await call({project:v2Project,operation:"run",command:"design",args:["plan","--spec","inbox/design.json"]});
    assert.equal(plannedV2.ok,true,JSON.stringify(plannedV2));
    const pendingV2=(plannedV2.data as {pending_assets:{id:string;prompt:string;references:unknown[]}[]}).pending_assets;
    assert.equal(pendingV2.length,2);
    const wmTask=pendingV2.find(t=>t.id==="title-wm")!;
    const bgTask=pendingV2.find(t=>t.id==="cover")!;
    assert.equal(wmTask.references.length,0);
    assert.match(wmTask.prompt,/Render ONLY the exact characters "出师表"/);
    assert.match(bgTask.prompt,/Editorial composition archetype \(split-right-stage\)/);
    assert.match(bgTask.prompt,/PRIMARY NARRATIVE FOCAL STAGES/);
  }finally{service.close();await rm(directory,{recursive:true,force:true});}
});

test("PPT workflow images: native provider receives actual reference pixels",async()=>{
  let body:Record<string,any>|undefined;
  const provider=imageProvider({IMAGE_GENERATION_ENABLED:"true",IMAGE_GENERATION_URL:"https://example.com/services/aigc/multimodal-generation/generation",IMAGE_GENERATION_MODEL:"qwen-image-3.0",IMAGE_GENERATION_API_KEY:"test"},async(_url,options)=>{
    if(!options?.body)return new Response(Buffer.from("fixture-image"));
    body=JSON.parse(String(options.body));return new Response(JSON.stringify({output:{choices:[{message:{content:[{image:"https://test.oss-cn-beijing.aliyuncs.com/image.png"}]}}]}}));
  });
  assert.equal(await provider!({prompt:"参考封面制作第二页",outputPath:"page.png",expectedVersion:null},AbortSignal.timeout(1000),["cGl4ZWxz"]),Buffer.from("fixture-image").toString("base64"));
  assert.equal(body?.input.messages[0].content[0].image,"data:image/png;base64,cGl4ZWxz");
  await assert.rejects(()=>provider!({prompt:"test",outputPath:"page.png",expectedVersion:null},AbortSignal.timeout(1000),["1","2","3","4"]),/three reference/);
});

test("PPT workflow: exported deck is versioned, downloadable and isolated",{timeout:30000},async()=>{
  const {db,pg}=await serviceDatabase("workspace"),repo=new WorkspaceRepository(db,new MemoryBlobs());
  const ws=await repo.ensure(alice),directory=await mkdtemp(join(tmpdir(),"ppt-export-"));
  const scope:WorkspaceAuthorization={actor:alice,workspaceId:ws.id,sessionId:randomUUID(),runId:randomUUID(),attempt:1,leaseId:randomUUID(),workerId:"test",tool:"ppt.workflow",leaseExpiresAt:new Date(Date.now()+60000).toISOString()};
  const service=pptWorkflowService({source:resolve("PPT-Workflow"),root:directory,python:resolve(".tools/ppt-workflow/venv/Scripts/python.exe")},repo);
  async function call(input:unknown){let p=await service.exchange({input:PptWorkflow.parse(input)},scope,async()=>{});while(p.state==="running"){await delay(20);p=await service.exchange({jobId:p.jobId},scope,async()=>{});}return p.result!;}
  try{
    const bytes=await renderPresentation(PresentationDeck.parse({title:"fixture",slides:[{elements:[{type:"text",x:10,y:10,w:80,h:20,text:"可编辑文本"}]}]}),AbortSignal.timeout(5000));
    const source=await repo.writePresentation(alice,ws.id,"input.pptx",null,bytes,randomUUID(),"fixture",async()=>{},scope);
    assert.equal((await call({operation:"import",path:"inbox/input.pptx",source:{path:source.path,version:source.version}})).ok,true);
    const operation={operation:"export",path:"inbox/input.pptx",outputPath:"output.pptx",expectedVersion:null};
    const first=await call(operation);assert.equal(first.ok,true,JSON.stringify(first));
    const metadata=first.data as {path:string;version:string};
    const downloaded=await repo.download(alice,ws.id,metadata.path,metadata.version);assert.deepEqual(Buffer.from(downloaded.dataBase64,"base64"),bytes);
    assert.deepEqual((await call(operation)).data,metadata);
    await assert.rejects(()=>repo.download(bob,ws.id,metadata.path,metadata.version));
    const files=await db.query("SELECT path FROM workspace.session_files WHERE session_id=$1",[scope.sessionId]);
    assert.ok(files.rows.some(row=>row.path==="output.pptx"));
  }finally{service.close();await pg.close();await rm(directory,{recursive:true,force:true});}
});
