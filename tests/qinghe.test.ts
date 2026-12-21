import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {AgentDefinition,TeachingCommand,TeachingDraft,TeachingOperation,TeachingRequest,TeachingView} from "@dsh-agent/contracts";
import {TeachingStore} from "../qinghe-design/src/index.js";
import {RunRepository} from "../dsh-agent-run-control/src/repository.js";
import {createRunControlApp} from "../dsh-agent-run-control/src/app.js";
import {createApiApp} from "../dsh-agent-api/src/app.js";
import {serviceClient} from "../dsh-agent-api/src/chat-client.js";
import {serviceDatabase} from "./workspace-catalog-helpers.js";
import {alice,bob,otherTenant} from "./helpers.js";

const scope={edition:"人教版",volume:"下册",grade:"七年级",unit:"Unit 1",subject:"英语"};
const evidence={scope,documentId:"英语",version:"2026",page:"p.6",quote:"Interview your partner."};
test("青禾教材空模板需补全，课时可分担单元目标，未覆盖课时目标的练习不能发布",async t=>{
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),workspace=randomUUID();
  const example=JSON.parse(await readFile(new URL("../docs/examples/qinghe-evidence.json",import.meta.url),"utf8"));
  let board=await repo.teaching(alice,workspace);
  async function send(body:object,warning?:RegExp) {
    board=await repo.teaching(alice,workspace,TeachingCommand.parse({revision:board.state.revision,...body}));
    if(warning) assert.match(board.warning??"",warning);else assert.equal(board.warning,undefined);
  }
  assert.equal(TeachingCommand.safeParse({action:"verify",revision:0,...example}).success,false);
  assert.deepEqual(Object.keys(example.scope).sort(),Object.keys(scope).sort());
  await send({action:"verify",scope,evidence:[evidence]});
  const citations=[board.state.evidence[0]!.id];
  const start=async(lesson:number|null)=>{
    await send({action:"task",lesson,classroomId:null,minutes:45});
    return board.state.tasks.at(-1)!.id;
  };
  const save=async(taskId:string,kind:string,parts:object[],options:object={},warning?:RegExp)=>{
    await send({action:"draft",taskId,draft:{kind,title:kind,body:"说明",parts,citations,...options}});
    const d=board.state.nodes.find(n=>n.draft?.kind===kind)!.draft!;
    await send({action:"publish",id:d.id,version:d.version},warning);
  };
  await save(await start(null),"unit",[{id:"g1",text:"提问"},{id:"g2",text:"记录"}],{lessons:["一","二"]});
  const task=await start(1);
  await save(task,"lesson",[{id:"a",text:"提出问题",goals:["g1"]},{id:"b",text:"追问原因",goals:["g1"]}]);
  await save(task,"plan",[{id:"p",text:"采访",goals:["a","b"],minutes:45}]);
  await save(task,"exercise",[{id:"q",text:"请提问",goals:["a"],knowledge:["问句"],answer:"What?",explanation:"示例",difficulty:"基础"}],{},/覆盖/);
  const node=board.state.nodes.find(n=>n.draft?.kind==="exercise")!;
  assert.deepEqual(node.draft!.issues,["未覆盖目标 b"]);
  assert.equal(node.current,undefined);
  await send({action:"reject",id:node.id,version:node.draft!.version});
  assert.equal(board.state.nodes.length,3);
});
test("青禾五课时单元、教案、练习与审校、依赖预览与教师发布",async t=>{
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),ws=randomUUID();
  let view=await repo.teaching(alice,ws);
  const change=async (op:object,warning?:RegExp)=>{
    view=await repo.teaching(alice,ws,TeachingCommand.parse({revision:view.state.revision,...op}));
    if(warning)assert.match(view.warning??"",warning);else assert.equal(view.warning,undefined);
  };
  await change({action:"verify",scope,evidence:[{...evidence,scope:{...scope,volume:"上册"}}]},/范围冲突/);
  await change({action:"verify",scope,evidence:[evidence,{...evidence,lesson:3,quote:"无关课文"}]});
  for(const a of [bob,otherTenant]) assert.equal((await repo.teaching(a,ws)).state.revision,0);
  assert.equal((await repo.teaching(alice,randomUUID())).state.revision,0);
  const citations=[view.state.evidence[0]!.id];
  const start=async(lesson:number|null,classroomId:string|null=null)=>{
    await change({action:"task",minutes:45,lesson,classroomId,constraints:"只用本次"});
    return view.state.tasks.at(-1)!.id;
  };
  const unitTask=await start(null);
  const make=(kind:string,fields:object={})=>TeachingDraft.parse({kind,title:kind,body:"教学内容",citations,
    parts:[{id:"a",text:"采访同学",goals:["a"]}],...fields});
  const unit=make("unit",{lessons:["一","二","三","四","五"],parts:[{id:"a",text:"表达"}]});
  const publish=async(kind:string,warning?:RegExp)=>{
    const v=view.state.nodes.find(n=>n.draft?.kind===kind)!.draft!;
    await change({action:"publish",id:v.id,version:v.version},warning);
  };
  await change({action:"draft",taskId:unitTask,draft:unit});
  await publish("unit");
  const lesson=await start(2);
  await change({action:"draft",taskId:lesson,draft:make("lesson",{citations:[view.state.evidence[1]!.id]})},/超出/);
  await change({action:"draft",taskId:lesson,draft:make("lesson")});
  await publish("lesson");
  await change({action:"class",name:"三班",term:"秋季",profile:"先示范"});
  const task=await start(2,view.state.classes[0]!.id);
  const origin={runId:randomUUID(),sourceTurnId:randomUUID()};
  const invoke=async(role:string,op:object,taskId=task)=>{
    const result=await db.transaction(async tx=>(await TeachingStore.bind(tx,alice,ws,true))
      .invoke(taskId,role,origin,TeachingOperation.parse(op),async()=>false));
    view=await repo.teaching(alice,ws);
    return result;
  };
  assert.doesNotMatch(JSON.stringify(await invoke("designer",{action:"context"},lesson)),/先示范/);
  assert.match(JSON.stringify(await invoke("designer",{action:"context"})),/先示范/);
  assert.doesNotMatch(JSON.stringify(await invoke("designer",{action:"search"})),/无关课文/);
  const plan=make("plan",{parts:[{id:"a",text:"采访",goals:["a"],minutes:45}]});
  const op={action:"draft",revision:view.state.revision,draft:plan};
  assert.equal((await invoke("router",op)).status,"blocked");
  assert.equal((await invoke("designer",{...op,revision:0})).status,"conflict");
  assert.equal((await invoke("designer",op)).status,"ok");
  assert.equal((await invoke("designer",op)).status,"ok");
  assert.equal(view.state.revision,op.revision+1);
  const exercise=make("exercise",{parts:[{id:"q",text:"问题",answer:"答案",explanation:"解析",difficulty:"基础",knowledge:["采访"],goals:["a"]}]});
  for (const d of [exercise,make("report"),make("deck",{parts:[{id:"page4",text:"采访",activity:"a",goals:["a"]}]})]){
    const result=await invoke(d.kind==="deck"?"designer":"reviewer",{action:"draft",draft:d,revision:view.state.revision});
    assert.equal(result.status,"ok",result.reason);
  }
  await publish("exercise",/依赖/);
  for(const kind of ["plan","exercise","report","deck"]) await publish(kind);
  assert.match(JSON.stringify(await invoke("reviewer",{action:"coverage"})),/coveredBy/);
  await change({action:"draft",taskId:unitTask,draft:{...unit,body:"能在真实情境中采访同伴"},locked:["a"]});
  assert.equal(view.impacts[0]!.affected.length,5);
  assert.deepEqual(view.impacts[0]!.affected.find(a=>a.id.startsWith("deck:"))?.parts,["page4"]);
  assert.match(JSON.stringify(await invoke("planner",{action:"coverage"},unitTask)),/"questions":\["q"\]/);
  assert.ok(view.state.nodes.every(n=>!n.stale.length));
  const firstVersion=view.state.nodes.find(n=>n.id==="unit")!.current!.version;
  const revision=view.state.revision;
  await publish("unit");
  assert.equal(view.state.nodes.filter(n=>n.stale.length).length,5);
  assert.equal((await repo.teachingVersion(alice,ws,firstVersion)).body,"教学内容");
  await assert.rejects(repo.teachingVersion(bob,ws,firstVersion),/NOT_FOUND/);
  assert.equal(view.state.nodes.find(n=>n.current?.kind==="plan")!.current!.body,"教学内容");
  await change({action:"close",taskId:task,revision},/变化/);
  const locked=await invoke("planner",{action:"draft",revision:view.state.revision,
    draft:{...unit,parts:[{id:"a",text:"尝试越过片段锁"}]}},unitTask);
  assert.match(locked.reason!,/锁定/);
  await change({action:"close",taskId:task});
  assert.equal((await invoke("designer",{action:"context"})).status,"blocked");
  assert.equal(TeachingOperation.safeParse({action:"publish"}).success,false);
  assert.equal(TeachingRequest.safeParse({action:"draft",uid:"spoof"}).success,false);
});

test("青禾项目接口使用已授权的项目工作区，拒绝伪造用户、范围与工作区",async t=>{
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),workspaceId=randomUUID(),projectId=randomUUID();
  const app=createRunControlApp({repository:repo,authenticateApi:async()=>alice,authenticateWorker:async()=>"worker",ready:async()=>{}});
  const base=await app.listen({host:"127.0.0.1",port:0});
  const api=createApiApp({authenticate:async()=>alice,chat:async(ctx,method,path,schema)=>{
    assert.equal(path,"/projects/"+projectId);
    return schema.parse({workspaceId,id:projectId,name:"测试",description:"",revision:1,createdAt:"",updatedAt:""});
  },runs:serviceClient(base,randomUUID()+randomUUID(),"dsh-agent-run-control")});
  t.after(async()=>{await api.close();await app.close();});
  const url="/api/v1/projects/"+projectId+"/teaching";
  const payload={action:"verify",scope,evidence:[evidence],revision:0};
  for(const extra of [{workspaceId},{uid:bob.uid}]){
    assert.equal((await api.inject({method:"POST",url,payload:{...payload,...extra}})).statusCode,400);
  }
  const r=await api.inject({method:"POST",url,payload});
  assert.equal(r.statusCode,200,r.body);
  assert.equal(TeachingView.parse((await api.inject(url)).json()).state.revision,1);
  assert.equal((await repo.teaching(alice,workspaceId)).state.revision,1);
  const post=async (change:object)=>{
    const response=await api.inject({method:"POST",url,payload:change});
    assert.equal(response.statusCode,200,response.body);
    const result=TeachingView.parse(response.json());
    assert.equal(result.warning,undefined);
    return result;
  };
  const inventory=await api.inject(url+"/materials?subject="+encodeURIComponent(scope.subject)+"&status=verified&page=1");
  assert.equal(inventory.statusCode,200,inventory.body);
  assert.equal(inventory.json().total,1);
  assert.equal((await api.inject(url+"/materials?uid=bob")).statusCode,400);
  const task=await post({action:"task",revision:1,lesson:null,classroomId:null,minutes:45});
  const draft=await post({action:"draft",revision:2,taskId:task.state.tasks[0]!.id,draft:{
    kind:"unit",title:"单元",body:"教学目标",parts:[{id:"a",text:"提问"}],lessons:["第一课"],citations:[task.state.evidence[0]!.id]}});
  const source={id:"unit",version:draft.state.nodes[0]!.draft!.version};
  await post({action:"publish",revision:3,...source});
  const saved=await post({action:"saveAsset",revision:4,title:"单元模板",tags:["采访"],source,partId:"a"});
  const asset=saved.resources!.assets[0]!;
  const preview=url+"/assets/"+asset.id+"/versions/";
  const response=await api.inject(preview+"1");
  assert.equal(response.statusCode,200,response.body);
  assert.equal(response.json().content.body,"提问");
  assert.equal((await api.inject(preview+"0")).statusCode,400);
  assert.equal((await api.inject(preview+"2")).statusCode,404);
});

test("青禾应用配置来自授权目录，项目冻结版本，扩展产物按字段、依赖和复核规则发布",async t=>{
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),workspaceId=randomUUID(),projectId=randomUUID();
  const template=AgentDefinition.parse(JSON.parse(await readFile(new URL("../dsh-agent-catalog/definitions/qinghe-teaching.v2.json",import.meta.url),"utf8")));
  const policy=template.application!;
  const ref={id:template.id,version:template.version};
  policy.historyLimit=2;
  policy.objects.push({id:"notes",label:"笔记",scope:"unit",parents:["unit"],coverage:"warn",duration:false,answers:false,
    allowDraftInput:false,review:true,fields:[{key:"count",type:"number",label:"数量",required:true}]});
  const writer=template.workflow!.steps[2]!;
  writer.id="author";writer.access!.writes.push("notes");
  const app=createRunControlApp({repository:repo,authenticateApi:async()=>alice,authenticateWorker:async()=>"worker",ready:async()=>{}});
  const base=await app.listen({host:"127.0.0.1",port:0});
  const api=createApiApp({authenticate:async()=>alice,chat:async(ctx,method,path,schema)=>
    schema.parse({workspaceId,id:projectId,name:"测试",description:"",revision:1,createdAt:"",updatedAt:""}),
    catalog:async(ctx,method,path,schema)=>{
      assert.equal(path,"/definitions/"+template.id+"/versions/2");return schema.parse(template);
    },runs:serviceClient(base,randomUUID()+randomUUID(),"dsh-agent-run-control")});
  t.after(async()=>{await api.close();await app.close();});
  const url="/api/v1/projects/"+projectId+"/teaching";
  const payload={action:"verify",scope,evidence:[evidence],revision:0,definition:ref};
  const post=(payload:object)=>api.inject({method:"POST",url,payload});
  assert.equal((await post({...payload,policy})).statusCode,400);
  const result=await post(payload);
  assert.equal(result.statusCode,200,result.body);
  let view=TeachingView.parse(result.json());
  assert.deepEqual(view.state.application?.definition,ref);
  assert.match((await post({...payload,revision:1})).json().warning,/绑定/);
  const send=async(op:object,warning?:RegExp)=>{
    view=await repo.teaching(alice,workspaceId,TeachingCommand.parse({revision:view.state.revision,...op}));
    if(warning)assert.match(view.warning??"",warning);else assert.equal(view.warning,undefined);
  };
  await send({action:"task",lesson:null,classroomId:null,minutes:40});
  const taskId=view.state.tasks[0]!.id,citations=[view.state.evidence[0]!.id];
  const common={title:"测试",body:"正文",citations,parts:[{id:"p",text:"片段"}]};
  await send({action:"draft",taskId,draft:{...common,kind:"unit",lessons:["一"]}});
  await send({action:"publish",id:"unit",version:3});
  const draft={...common,kind:"notes",values:{count:0}};
  await send({action:"draft",taskId,draft:{...draft,values:{count:"错误"}}},/数量/);
  const invoke=(role:string,definition=template)=>db.transaction(async tx=>(await TeachingStore.bind(tx,alice,workspaceId,true))
    .invoke(taskId,role,{runId:randomUUID(),sourceTurnId:randomUUID()},TeachingOperation.parse({action:"draft",revision:4,draft}),async()=>false,definition));
  assert.equal((await invoke("author",{...template,version:3})).status,"blocked");
  assert.equal((await invoke("planner")).status,"blocked");
  assert.equal((await invoke("designer")).status,"blocked");
  assert.equal((await invoke("author")).status,"ok");
  view=await repo.teaching(alice,workspaceId);
  assert.ok(view.state.nodes[1]!.draft!.warnings!.length);
  await send({action:"publish",id:"notes",version:5},/复核/);
  await send({action:"review",id:"notes",version:5});
  await send({action:"draft",taskId,draft});
  await send({action:"publish",id:"notes",version:7},/复核/);
  await send({action:"review",id:"notes",version:7});
  await send({action:"publish",id:"notes",version:7});
  assert.equal(view.state.nodes[1]!.current?.values?.count,0);
  assert.equal(view.history.length,2);
  assert.equal((await repo.teaching(bob,workspaceId)).state.application,undefined);
});

test("青禾旧项目按写迁移保留历史、锁和复核，不覆盖同工作区通用项目",async t=>{
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),ws=randomUUID(),taskId=randomUUID(),citation=randomUUID(),at=new Date().toISOString();
  const template=AgentDefinition.parse(JSON.parse(await readFile(new URL("../dsh-agent-catalog/definitions/project-research.v1.json",import.meta.url),"utf8")));
  const definition={id:template.id,version:1};
  await repo.objects(alice,ws,{action:"bind",revision:0,definition},{definition,policy:template.objectPolicy!});
  const version={kind:"unit",id:"unit",title:"旧单元",version:1,base:0,inputs:[],issues:[],createdAt:at,locked:["g"],
    taskId,body:"原始正文",citations:[citation],memories:[],parts:[{id:"g",text:"目标",goals:[],knowledge:[]}],lessons:["一"]};
  const legacy={scope,classes:[],evidence:[{...evidence,id:citation,verifiedAt:at}],tasks:[{id:taskId,minutes:45,closed:false,lesson:null,classroomId:null}],
    nodes:[{id:"unit",draft:version,reviewedVersion:1,stale:[]}]};
  const key=[alice.tenantId,alice.uid,ws];
  await db.transaction(async tx=>{
    await tx.query("SELECT set_config('qinghe.tenant',$1,true),set_config('qinghe.uid',$2,true),set_config('qinghe.workspace',$3,true)",key);
    await tx.query("INSERT INTO run_control.qinghe_designs(tenant_id,owner_uid,workspace_id,revision,data) VALUES($1,$2,$3,2,$4)",[...key,JSON.stringify(legacy)]);
    await tx.query("INSERT INTO run_control.qinghe_versions(tenant_id,owner_uid,workspace_id,revision,action,change) VALUES($1,$2,$3,1,'draft',$4),($1,$2,$3,2,'review',$5)",
      [...key,JSON.stringify({version}),JSON.stringify({reviewedVersion:1})]);
  });
  const before=await repo.teaching(alice,ws);
  assert.equal(before.state.nodes[0]!.reviewedVersion,1);
  assert.equal((await repo.teachingVersion(alice,ws,1)).body,"原始正文");
  await assert.rejects(db.transaction(async tx=>{
    await TeachingStore.bind(tx,alice,ws,true);
    throw Error("simulate rollback");
  }),/rollback/);
  const after=await repo.teaching(alice,ws,{action:"class",revision:2,name:"新班",term:"春",profile:"A"});
  assert.deepEqual(after.history.slice(1),before.history);
  assert.deepEqual(after.state.nodes,before.state.nodes);
  assert.equal((await repo.teachingVersion(alice,ws,1)).body,"原始正文");
  const stored=await repo.teaching(alice,ws);
  assert.equal(stored.state.revision,3);assert.equal(stored.state.evidence[0]!.id,citation);
  assert.equal(stored.state.nodes[0]!.draft!.locked[0],"g");
  assert.equal((await repo.objects(alice,ws)).revision,1);
  assert.equal((await repo.teaching(bob,ws)).state.nodes.length,0);
  await assert.rejects(repo.teachingVersion(bob,ws,1),/NOT_FOUND/);
});

test("青禾片段级同步限定影响、任务、锁及版本，支持部分采纳，禁止整份重写",async t=>{
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),ws=randomUUID();
  let view=await repo.teaching(alice,ws);
  async function send(op:object){
    view=await repo.teaching(alice,ws,TeachingCommand.parse({...op,revision:view.state.revision}));
    assert.equal(view.warning,undefined);
  }
  await send({action:"verify",scope,evidence:[evidence]});
  const citations=[view.state.evidence[0]!.id];
  const create=async(lesson:number|null)=>{
    await send({action:"task",lesson,classroomId:null,minutes:45});
    return view.state.tasks.at(-1)!.id;
  };
  const unitTask=await create(null);
  const unit={kind:"unit",title:"单元",body:"正文",citations,lessons:["一","二"],parts:[{id:"a",text:"甲"},{id:"b",text:"乙"}]};
  const publish=async(id:string)=>send({action:"publish",id,version:view.state.nodes.find(n=>n.id===id)!.draft!.version});
  await send({action:"draft",taskId:unitTask,draft:unit});await publish("unit");
  const taskId=await create(1);
  const parts=["p","q","locked","other"].map(id=>({id,text:id,goals:[id==="other"?"b":"a"]}));
  const lesson={kind:"lesson",title:"课时",body:"保持原文",citations,parts};
  await send({action:"draft",taskId,draft:lesson,locked:["locked"]});await publish("lesson:1");
  const other=await create(2);
  await send({action:"draft",taskId:other,draft:{...lesson,parts:[{id:"x",text:"无关目标",goals:["b"]}]}});
  await publish("lesson:2");
  unit.parts[0]!.text="新目标";
  await send({action:"draft",taskId:unitTask,draft:unit});
  assert.deepEqual(view.impacts[0]!.affected[0]!.parts,["p","q","locked"]);
  await publish("unit");
  assert.equal(view.state.nodes[2]!.stale.length,0);
  const base=view.state.nodes[1]!.current!,revision=view.state.revision;
  const origin={runId:randomUUID(),sourceTurnId:randomUUID()};
  const invoke=async(op:object,task=taskId)=>db.transaction(async tx=>(await TeachingStore.bind(tx,alice,ws,true))
    .invoke(task,"planner",origin,TeachingOperation.parse({revision,...op}),async()=>false));
  const patch=(ids:string[])=>({action:"sync",patch:{id:base.id,version:base.version,parts:ids.map(id=>({...parts.find(p=>p.id===id),text:"修改 "+id}))}});
  assert.match((await invoke({action:"draft",draft:lesson})).reason!,/sync/);
  assert.equal((await invoke(patch(["p"]),unitTask)).status,"blocked");
  assert.equal((await invoke(patch(["p"]),other)).status,"blocked");
  assert.match((await invoke(patch(["locked"]))).reason!,/锁定/);
  assert.match((await invoke(patch(["other"]))).reason!,/影响/);
  assert.equal((await invoke(patch(["p","q"]))).status,"ok");
  assert.equal((await invoke(patch(["p","q"]))).status,"ok");
  view=await repo.teaching(alice,ws);
  assert.equal(view.state.revision,revision+1);
  assert.deepEqual(view.state.nodes[1]!.current,base);
  await send({action:"selectParts",id:base.id,version:revision+1,parts:["q"]});
  const proposal=view.state.nodes[1]!.draft!;
  assert.deepEqual(proposal.parts.map(p=>p.text),["p","修改 q","locked","other"]);
  assert.deepEqual(proposal.sync,{changed:["q"],retained:["p"]});
  assert.equal(proposal.body,base.body);assert.equal(proposal.sourceTurnId,origin.sourceTurnId);
  assert.ok(view.state.nodes[1]!.stale.length);
  await publish(base.id);
  assert.equal(view.state.nodes[1]!.stale.length,0);
  assert.deepEqual(view.state.nodes[1]!.current!.locked,["locked"]);
  assert.equal((await repo.teachingVersion(alice,ws,base.version)).parts[1]!.text,"q");
});
