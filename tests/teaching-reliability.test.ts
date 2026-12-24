import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {TeachingCommand,TeachingOperation,AgentDefinition} from "@dsh-agent/contracts";
import {installCache,withDatabaseCache} from "@dsh-agent/database";
import {TeachingStore} from "../qinghe-design/src/index.js";
import {RunRepository} from "../dsh-agent-run-control/src/repository.js";
import {serviceDatabase} from "./workspace-catalog-helpers.js";
import {alice,bob,otherTenant} from "./helpers.js";

const scope={subject:"语文",edition:"人教版",grade:"七年级",volume:"上册",unit:"一"};
const evidence={scope,documentId:"示例",version:"一",page:"p1",quote:"原文片段"};
const task={action:"task",lesson:null,classroomId:null,minutes:45};
async function setup(t:TestContext){
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),ws=randomUUID();
  const def=AgentDefinition.parse(JSON.parse(await readFile(new URL("../dsh-agent-catalog/definitions/qinghe-teaching.v2.json",import.meta.url),"utf8")));
  const ref={id:def.id,version:def.version};
  let board=await repo.teaching(alice,ws,{action:"verify",scope,revision:0,definition:ref,evidence:[evidence,{...evidence,page:"2",quote:"更正"}]},
    {definition:ref,policy:def.application!});
  const post=async (change:object,warning?:RegExp)=>{
    board=await repo.teaching(alice,ws,TeachingCommand.parse({revision:board.state.revision,...change}));
    if(warning)assert.match(board.warning??"",warning);else assert.equal(board.warning,undefined);
    return board;
  };
  const taskId=(await post(task)).state.tasks[0]!.id;
  const origin={runId:randomUUID(),sourceTurnId:randomUUID()};
  const invoke=async(role:string,op:object)=>{
    const result=await db.transaction(async tx=>(await TeachingStore.bind(tx,alice,ws,true))
      .invoke(taskId,role,origin,TeachingOperation.parse(op),async()=>false,def));
    board=await repo.teaching(alice,ws);
    return result;
  };
  const draft={kind:"unit",title:"初稿",body:"内容",parts:[{id:"g",text:"目标"}],lessons:["第一课"],citations:[board.state.evidence[0]!.id]};
  return {repo,db,pg,ws,def,post,taskId,invoke,draft,view:()=>board};
}
test("青禾 P3 误引在编辑、拒绝重建后仍阻断，移除原引用后允许发布",async t=>{
  const {draft,post,taskId,view}=await setup(t);
  const write=()=>post({action:"draft",taskId,draft});
  const decide=(action:string,warning?:RegExp)=>post({action,id:"unit",version:view().state.nodes[0]!.draft!.version},warning);
  await write();
  await post({action:"feedback",category:"citation",citationId:draft.citations[0],id:"unit",version:view().state.revision,note:"误引"});
  draft.title="改标题";await write();
  await decide("publish",/质量问题/);
  await decide("reject");await write();
  await decide("publish",/质量问题/);
  draft.citations=[view().state.evidence[1]!.id];await write();
  await decide("publish");
  assert.equal(view().state.feedback![0]!.resolvedAt,undefined);
  assert.equal(view().quality!.published,1);
});
test("青禾 P3 索引补全和归属后按内容去重，冲突整批回退",async t=>{
  const {repo,ws,post}=await setup(t);
  const index={kind:"guide",documentId:"补充",version:"1"};
  await post({action:"importMaterials",entries:[index]});
  const current=async()=> (await repo.teachingShelf(alice,ws,{kind:"guide",page:1})).items[0]!;
  const i=await current();
  await post({action:"completeMaterial",id:i.id,expected:i.revision,page:"1",quote:"补充"});
  const a=await current();
  await post({action:"reviewMaterials",decision:"assign",items:[{id:a.id,revision:a.revision}]});
  await post({action:"importMaterials",entries:[{...index,page:"1",quote:"补充",scope}]},/全部登记/);
  await post({action:"importMaterials",entries:[index]},/全部登记/);
  assert.equal((await repo.teachingShelf(alice,ws,{kind:"guide",page:1})).total,1);
  const existing=await current();
  await post({action:"importMaterials",entries:[{...index,page:"2",quote:"更正",scope}]});
  await post({action:"completeMaterial",id:existing.id,expected:existing.revision,page:"2",quote:"更正"},/重复/);
});
test("青禾 P3 目录和原文分权，知识点重放返回相同回执，审批拒绝过期请求",async t=>{
  const {invoke,def,view,post,draft}=await setup(t);
  const router=def.workflow!.steps[0]!.access!;
  assert.equal((await invoke("router",{action:"search"})).status,"blocked");
  router.directory=true;
  const context=await invoke("router",{action:"context"});
  assert.match(JSON.stringify(context.data),/示例/);
  assert.doesNotMatch(JSON.stringify(context.data),/原文片段/);
  router.readEvidence=true;
  assert.match(JSON.stringify(await invoke("router",{action:"search"})),/原文片段/);
  const points=[{name:"概念",category:"词汇",description:"释义",evidenceId:draft.citations[0]}];
  const op={action:"suggestPoints",revision:view().state.revision,points};
  assert.equal((await invoke("router",op)).status,"blocked");
  const result=await invoke("evidence",op);
  assert.ok(result.pause);
  assert.deepEqual(await invoke("evidence",op),result);
  assert.equal((await invoke("evidence",{...op,points:[{...points[0],name:"另一项"}]})).status,"conflict");
  assert.equal(view().state.approvals!.length,1);
  const approve={action:"approval",id:result.pause,decision:"approve"};
  await post(approve,/处理本批/);
  await post({action:"reviewPoints",ids:view().state.points!.map(p=>p.id),decision:"approve"});
  await post({...approve,revision:result.revision},/内容已变化/);
  await post(approve);
  await post(approve,/已处理/);
  await post({action:"reviewPoints",ids:view().state.points!.map(p=>p.id),decision:"reopen"},/本批知识点已审批/);
  await post({...approve,decision:"cancel"});
  assert.equal(view().state.approvals![0]!.state,"canceled");
});
test("青禾 P3 退回的知识点可原名修正，历史和新审批分别保留",async t=>{
  const {invoke,view,post,draft,db,ws,taskId,def,repo}=await setup(t);
  const point={name:"概念",category:"词汇",description:"释义",evidenceId:draft.citations[0]};
  const first=await invoke("evidence",{action:"suggestPoints",revision:view().state.revision,points:[point]});
  const id=view().state.points![0]!.id;
  await post({action:"reviewPoints",ids:[id],decision:"reject",reason:"说明不完整"});
  await post({action:"approval",id:first.pause,decision:"return",reason:"补充释义"});
  const runId=randomUUID();
  await db.transaction(async tx=>(await TeachingStore.bind(tx,alice,ws,true)).begin(taskId,def,runId));
  const revision=(await repo.teaching(alice,ws)).state.revision;
  const next=await db.transaction(async tx=>(await TeachingStore.bind(tx,alice,ws,true)).invoke(taskId,"evidence",
    {runId,sourceTurnId:randomUUID()},TeachingOperation.parse({action:"suggestPoints",revision,
      points:[{...point,description:"修正后的释义"}]}),async()=>false,def));
  assert.ok(next.pause && next.pause!==first.pause);
  const {state}=await repo.teaching(alice,ws);
  assert.equal(state.points!.length,1);
  assert.equal(state.points![0]!.id,id);
  assert.equal(state.points![0]!.status,"pending");
  assert.equal(state.points![0]!.description,"修正后的释义");
  assert.deepEqual(state.approvals!.map(a=>a.state),["completed","waiting"]);
});
test("青禾 P3 草稿待审、退回原步骤、失败重试与单次续办授权",async t=>{
  const {invoke,draft,view,post,def,db,ws,taskId}=await setup(t);
  def.workflow!.steps[2]!.access!.pauseAfterDraft=true;
  const result=await invoke("planner",{action:"draft",draft,revision:view().state.revision});
  assert.ok(result.pause);
  const act={action:"approval",id:result.pause,decision:"return",reason:"调整课时"};
  await post(act,/拒绝/);
  await post({action:"reject",id:"unit",version:result.revision});
  await post(act);
  const claim=(runId:string)=>db.transaction(async tx=>(await TeachingStore.bind(tx,alice,ws,true)).begin(taskId,def,runId));
  const id=randomUUID();
  assert.equal((await claim(id))?.stepId,"planner");
  await assert.rejects(claim(randomUUID()),/待办/);
  await db.transaction(async tx=>(await TeachingStore.bind(tx,alice,ws,true)).end(id,false));
  const current=await db.transaction(async tx=>(await TeachingStore.bind(tx,alice,ws,false)).view());
  assert.equal(current.state.approvals![0]!.state,"interrupted");
  await post({...act,decision:"retry",revision:current.state.revision});
  assert.equal((await claim(randomUUID()))?.decision,"return");
});
test("青禾 P3 历史嵌入式项目迁移、分行写入、跨实例缓存失效与用户隔离",async t=>{
  const {repo,db,ws,view}=await setup(t);
  await db.transaction(async tx=>{
    await TeachingStore.bind(tx,alice,ws,true);
    await tx.query("DELETE FROM run_control.teaching_materials");
    await tx.query("DELETE FROM run_control.object_entries WHERE category='evidence'");
    await tx.query("UPDATE run_control.object_projects SET binding=$1",[JSON.stringify({scope,application:view().state.application,evidence:view().state.evidence,classes:[]})]);
    await installCache(tx,"run_control");
  });
  assert.equal((await repo.teachingStorage(alice,ws)).format,"embedded");
  assert.equal((await repo.teachingStorage(alice,ws)).missing,2);
  const cached=withDatabaseCache(db,"run_control");t.after(()=>cached.closeCache());
  const replica=new RunRepository(cached);
  await replica.teaching(alice,ws);
  await replica.teaching(alice,ws);
  assert.ok(cached.cacheStats().hits>0);
  await repo.teaching(alice,ws,{action:"migrateEvidence",revision:view().state.revision});
  const after=await replica.teaching(alice,ws);
  assert.equal(after.state.revision,view().state.revision+1);
  assert.deepEqual(after.state.evidence,view().state.evidence);
  assert.deepEqual(await repo.teachingStorage(alice,ws),{format:"rows",missing:0,evidence:2,merged:0});
  for(const user of [bob,otherTenant])assert.equal((await replica.teaching(user,ws)).state.evidence.length,0);
  await db.transaction(async tx=>{
    await TeachingStore.bind(tx,alice,ws,false);
    assert.equal((await tx.query("SELECT id FROM run_control.object_entries WHERE category='evidence'")).rows.length,2);
    assert.ok(!(await tx.query("SELECT binding->'evidence' AS payload FROM run_control.object_projects")).rows[0]!.payload);
  });
});
