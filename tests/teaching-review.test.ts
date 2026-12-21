import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {AgentDefinition,TeachingCommand,TeachingOperation,ShelfQuery} from "@dsh-agent/contracts";
import {TeachingStore} from "../qinghe-design/src/index.js";
import {RunRepository} from "../dsh-agent-run-control/src/repository.js";
import {serviceDatabase} from "./workspace-catalog-helpers.js";
import {alice,bob,otherTenant} from "./helpers.js";

const scope={subject:"语文",edition:"人教版",grade:"九年级",volume:"下册",unit:"一"};
const item={scope,documentId:"教材",version:"1",page:"p.1",quote:"例句"};
const asRef=({id,revision}:{id:string;revision:number})=>({id,revision});
async function setup(t:TestContext){
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),ws=randomUUID();
  let v=await repo.teaching(alice,ws);
  const send=async (op:object,warning?:RegExp)=>{
    const before=v.state.revision;
    v=await repo.teaching(alice,ws,TeachingCommand.parse({revision:before,...op}));
    if(warning){
      assert.match(v.warning??"",warning);
      assert.equal(v.state.revision,before);
    }else assert.equal(v.warning,undefined);
    return v;
  };
  const origin={runId:randomUUID(),sourceTurnId:randomUUID()};
  const invoke=async(role:string,op:object)=>{
    const result=await db.transaction(async tx=>(await TeachingStore.bind(tx,alice,ws,true))
      .invoke(v.state.tasks.at(-1)?.id,role,origin,TeachingOperation.parse({revision:v.state.revision,...op}),async()=>false));
    v=await repo.teaching(alice,ws);
    return result;
  };
  const list=(query:object={},user=alice,workspace:string=ws)=>repo.teachingShelf(user,workspace,ShelfQuery.parse(query));
  await send({action:"scope",scope});
  return {repo,ws,send,invoke,list,view:()=>v};
}
test("青禾资料地图批量登记、分页、归属和核验按用户隔离且整批检查范围",async t=>{
  const {ws,repo,send,list,view}=await setup(t);
  const entry={...item,kind:"textbook"};
  const entries=[entry,entry,{...entry,scope:{...scope,subject:"数学"}},{documentId:"未归属",version:"a",kind:"guide"}];
  await send({action:"importMaterials",entries});
  await send({action:"importMaterials",entries},/全部登记/);
  assert.equal((await list()).total,3);
  assert.equal((await list({query:"未归属"})).total,1);
  for(const user of [bob,otherTenant]){
    assert.equal((await list({},user)).total,0);
    assert.deepEqual((await list({},user)).groups,[]);
  }
  const pending=(await list({status:"pending"})).items;
  const review={action:"reviewMaterials",decision:"verify",items:pending.map(asRef)};
  await send(review,/不一致/);
  assert.equal((await list({status:"verified"})).total,0);
  const chosen=(await list({subject:"语文"})).items[0]!;
  await send({...review,items:[asRef(chosen)]});
  assert.equal(view().state.evidence.length,1);
  await send({...review,items:[asRef(chosen)]},/已变化/);
  const second=randomUUID();
  const verified=(await list({status:"verified"},alice,second)).items[0]!;
  await repo.teaching(alice,second,TeachingCommand.parse({action:"scope",scope,revision:0}));
  const reuse=await repo.teaching(alice,second,TeachingCommand.parse({...review,items:[asRef(verified)],revision:1}));
  assert.notEqual(reuse.state.evidence[0]!.id,view().state.evidence[0]!.id);
  const index=(await list({unassigned:"1"})).items[0]!;
  await send({action:"completeMaterial",id:index.id,expected:index.revision,page:"1",quote:"补充正文"});
  const current=async()=>[asRef((await list({kind:"guide"})).items[0]!)];
  await send({...review,items:await current(),decision:"assign"});
  assert.equal((await list({unassigned:"1"})).total,0);
  await send({...review,items:await current(),decision:"reject",reason:"定位错误"});
  await send({...review,items:await current()},/重新打开/);
  await send({...review,items:await current(),decision:"reopen"});
  const pendingGuide=(await current())[0]!;
  await send({action:"completeMaterial",id:pendingGuide.id,expected:pendingGuide.revision,page:"2",quote:"更正后原文"});
  await send({...review,items:await current()});
  assert.equal(view().state.evidence.length,2);
  assert.equal(view().state.evidence[1]!.quote,"更正后原文");
  await send({action:"importMaterials",entries:Array.from({length:35},(_,i)=>({...entry,version:String(i+2)}))});
  assert.equal((await list({page:2})).items.length,8);
  assert.equal((await list({},alice,ws)).total,38);
});
test("青禾知识点只能由资料步骤提议，审核前与撤回后不可见，跨课时拒绝",async t=>{
  const {send,invoke,view}=await setup(t);
  await send({action:"verify",scope,evidence:[item,{...item,lesson:2,page:"p.2"}]});
  await send({action:"task",lesson:null,classroomId:null,minutes:45});
  const id=view().state.evidence[0]!.id;
  const point={name:"反问",category:"修辞",description:"加强语气",evidenceId:id};
  const op={action:"suggestPoints",points:[point,point]};
  assert.equal((await invoke("designer",op)).status,"blocked");
  assert.equal((await invoke("evidence",op)).status,"ok");
  assert.equal(view().state.points!.length,1);
  const context=async(role="designer")=>JSON.stringify((await invoke(role,{action:"context"})).data);
  assert.doesNotMatch(await context(),/加强语气/);
  const ids=view().state.points!.map(p=>p.id);
  await send({action:"reviewPoints",decision:"approve",ids});
  assert.match(await context(),/加强语气/);
  assert.doesNotMatch(await context("router"),/加强语气/);
  await send({action:"reviewPoints",decision:"reopen",ids});
  await send({action:"reviewPoints",decision:"reject",ids,reason:"请核对"});
  assert.doesNotMatch(await context(),/加强语气/);
  await send({action:"correctPoint",id:ids[0],...point,description:"重新核对"});
  assert.equal(view().state.points![0]!.status,"pending");
  assert.doesNotMatch(await context(),/重新核对/);
  await send({action:"points",points:[{...point,evidenceId:randomUUID()}]},/已核验/);
  await send({action:"draft",taskId:view().state.tasks[0]!.id,draft:{kind:"unit",title:"课题",body:"简介",
    parts:[{id:"g",text:"目标"}],lessons:["一","二"],citations:[id]}});
  await send({action:"publish",id:"unit",version:view().state.revision});
  await send({action:"task",lesson:1,classroomId:null,minutes:45});
  assert.equal((await invoke("evidence",{...op,points:[{...point,evidenceId:view().state.evidence[1]!.id}]})).status,"blocked");
});
test("青禾质量评测校验误引、阻断发布、跟踪覆盖与最终模型采纳",async t=>{
  const {send,view,invoke}=await setup(t);
  await send({action:"verify",scope,evidence:[item]});
  const taskId=(await send({action:"task",lesson:null,classroomId:null,minutes:45})).state.tasks[0]!.id;
  const citationId=view().state.evidence[0]!.id;
  const draft={kind:"unit",title:"标题",body:"正文",parts:[{id:"g",text:"目标"}],lessons:["一"],citations:[citationId]};
  assert.equal((await invoke("planner",{action:"draft",draft})).status,"ok");
  const version=view().state.revision;
  assert.equal(view().quality!.gaps.length,1);
  const op={action:"feedback",id:"unit",version,category:"citation",citationId,note:"页码不符",partId:"g"};
  await send({...op,citationId:randomUUID()},/实际采用/);
  await send(op);
  await send({action:"publish",id:"unit",version},/质量问题/);
  const ticketId=view().state.feedback![0]!.ticketId;
  await send({action:"resolveFeedback",ticketId,resolution:"已核对"});
  await send({action:"draft",taskId,draft:{...draft,body:"修订"}});
  await send({action:"publish",id:"unit",version:view().state.revision});
  assert.equal(view().quality!.adopted,1);
  assert.equal(view().quality!.revised,1);
  await send({action:"draft",taskId,draft});
  await send({action:"publish",id:"unit",version:view().state.revision});
  assert.equal(view().quality!.published,2);
  assert.equal(view().quality!.adopted,1);
  assert.equal((await invoke("planner",{action:"draft",draft})).status,"ok");
  await send({action:"reject",id:"unit",version:view().state.revision});
  assert.equal(view().quality!.declined,1);
});

test("青禾教学技能须在固定版本中选用并授权给所有起草角色",async()=>{
  const d=AgentDefinition.parse(JSON.parse(await readFile(new URL("../dsh-agent-catalog/definitions/qinghe-teaching.v2.json",import.meta.url),"utf8")));
  const plan=d.application!.objects.find(o=>o.id==="plan")!;
  plan.skillId="guided";
  assert.equal(AgentDefinition.safeParse(d).success,false);
  d.skillLibrary={mode:"selected",skills:[{id:"guided",version:2}]};
  const designer=d.workflow!.steps.find(step=>step.access?.writes.includes("plan"))!;
  designer.access!.skillIds=[];
  assert.equal(AgentDefinition.safeParse(d).success,false);
  designer.access!.skillIds=["guided"];
  assert.equal(AgentDefinition.safeParse(d).success,true);
});
