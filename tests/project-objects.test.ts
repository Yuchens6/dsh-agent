import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {AgentDefinition,ObjectCommand,ObjectPolicy,ObjectView,StudioPublish} from "@dsh-agent/contracts";
import {RunRepository} from "../dsh-agent-run-control/src/repository.js";
import {createRunControlApp} from "../dsh-agent-run-control/src/app.js";
import {createApiApp} from "../dsh-agent-api/src/app.js";
import {serviceClient} from "../dsh-agent-api/src/chat-client.js";
import {StudioRepository} from "../dsh-agent-catalog/src/studio.js";
import {CatalogRepository} from "../dsh-agent-catalog/src/repository.js";
import {serviceDatabase} from "./workspace-catalog-helpers.js";
import {alice,bob,otherTenant} from "./helpers.js";

const template=AgentDefinition.parse(JSON.parse(await readFile(new URL("../dsh-agent-catalog/definitions/project-research.v1.json",import.meta.url),"utf8")));
const ref={id:template.id,version:template.version},binding={definition:ref,policy:template.objectPolicy!};
const experiment={kind:"experiment",title:"记录",values:{method:"A",samples:5,result:"B"},links:[]};

test("通用对象 · Studio 从授权模板发布，校验环、字段、角色及跨模板权限",async t=>{
  const {pg,db}=await serviceDatabase("catalog");t.after(()=>pg.close());
  const catalog=new CatalogRepository(db),studio=new StudioRepository(db);
  const {name,description,tools,skills,systemPrompt,objectPolicy,workflow}=template;
  const proposal=StudioPublish.parse({name,description,tools,skills,systemPrompt,objectPolicy,workflow,base:ref,slug:"research",expectedVersion:0});
  await catalog.publish(template,alice.tenantId,false);
  const admin={...alice,roles:["tenant-admin"]};
  assert.deepEqual((await studio.publish(admin,proposal)).objectPolicy,objectPolicy);
  await assert.rejects(studio.publish(admin,{...proposal,objectPolicy:undefined}),/FORBIDDEN/);
  await assert.rejects(studio.publish(bob,proposal),/FORBIDDEN/);
  const bad=structuredClone(objectPolicy!);
  bad.relations.push({...bad.relations[0]!,id:"cycle",to:"report",from:"experiment"});
  assert.equal(ObjectPolicy.safeParse(bad).success,false);
  bad.relations.pop();bad.objects[0]!.rules[0]!.field="result";
  assert.equal(ObjectPolicy.safeParse(bad).success,false);
  proposal.workflow!.steps[0]!.access!.writes.push("unapproved");
  assert.equal(AgentDefinition.safeParse({...template,workflow:proposal.workflow}).success,false);
});
test("通用对象 · 版本绑定、规则、审批失效、上下游影响、历史和身份隔离",async t=>{
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),workspaceId=randomUUID(),projectId=randomUUID();
  const app=createRunControlApp({repository:repo,authenticateApi:async()=>alice,authenticateWorker:async()=>"worker",ready:async()=>{}});
  const base=await app.listen({host:"127.0.0.1",port:0});
  const api=createApiApp({authenticate:async()=>alice,chat:async(ctx,method,path,schema)=>{
    assert.equal(path,"/projects/"+projectId);
    return schema.parse({workspaceId,id:projectId,name:"实验",description:"",revision:1,createdAt:"",updatedAt:""});
  },catalog:async(ctx,method,path,schema)=>{
    assert.equal(path,"/definitions/"+ref.id+"/versions/1");return schema.parse(template);
  },runs:serviceClient(base,randomUUID()+randomUUID(),"dsh-agent-run-control")});
  t.after(async()=>{await api.close();await app.close();});
  const url="/api/v1/projects/"+projectId+"/objects";
  const post=(payload:object)=>api.inject({method:"POST",url,payload});
  let view=ObjectView.parse((await api.inject(url)).json());
  async function send(command:object,warning?:RegExp){
    const prev=view.revision;
    const result=await post({revision:prev,...command});
    assert.equal(result.statusCode,200,result.body);
    view=ObjectView.parse(result.json());
    if(warning)assert.match(view.warning??"",warning);else assert.equal(view.warning,undefined);
    assert.equal(view.revision,warning?prev:prev+1);
  }
  assert.equal((await post({action:"bind",definition:ref,revision:0,binding})).statusCode,400);
  await send({action:"bind",definition:ref});
  await send({action:"bind",definition:ref},/绑定/);
  await send({action:"draft",draft:{...experiment,values:{...experiment.values,samples:0}}},/至少/);
  await send({action:"draft",draft:experiment});
  const id=view.nodes[0]!.id;
  await send({action:"publish",id,version:2},/先完成/);
  await send({action:"approve",id,version:2});
  await send({action:"draft",id,draft:experiment});
  await send({action:"publish",id,version:4},/先完成/);
  await send({action:"approve",id,version:4});
  await send({action:"publish",id,version:4});
  const report={kind:"report",title:"报告",values:{body:"结论",verified:false},links:[{relation:"uses",target:id,version:4,field:"result"}]};
  await send({action:"draft",draft:{...report,links:[]}},/需要/);
  await send({action:"draft",draft:report});
  const child=view.nodes.find(n=>n.id!==id)!.id;
  await send({action:"approve",id:child,version:7},/核验/);
  report.values.verified=true;
  await send({action:"draft",id:child,draft:report});
  for(const action of ["approve","approve","publish"])await send({action,id:child,version:8});
  await send({action:"draft",id,draft:{...experiment,title:"新记录"}});
  await send({action:"approve",id,version:12});
  await send({action:"publish",id,version:12});
  assert.deepEqual(view.nodes.find(n=>n.id===child)!.stale,[id]);
  await send({action:"draft",id:child,draft:report},/版本已变化/);
  await send({action:"draft",revision:3,draft:experiment},/项目已变更/);
  assert.equal((await api.inject(url+"/history/4")).json().title,"记录");
  assert.equal((await repo.objects(bob,workspaceId)).nodes.length,0);
  assert.equal((await repo.objects(otherTenant,workspaceId)).binding,undefined);
  assert.equal((await repo.objects(alice,randomUUID())).nodes.length,0);
  await assert.rejects(repo.objectVersion(bob,workspaceId,4),/NOT_FOUND/);
});
test("通用对象 · 任务校验优先级、截止时间、状态转换和恢复",async t=>{
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),workspace=randomUUID();
  let view=await repo.objects(alice,workspace,{action:"bind",revision:0,definition:ref},binding);
  async function send(cmd:object){
    view=await repo.objects(alice,workspace,ObjectCommand.parse({revision:view.revision,...cmd}));
    return view;
  }
  const task={action:"task",title:"任务",priority:"high"};
  assert.match((await send({...task,due:"2020-01-01T00:00:00Z"})).warning!,/截止时间/);
  await send(task);
  const id=view.tasks[0]!.id;
  for(const status of ["active","waiting","active","failed","active","completed"]){
    await send({action:"transition",id,status});assert.equal(view.tasks[0]?.status,status);
  }
  assert.match((await send({action:"transition",id,status:"active"})).warning!,/不允许/);
});
