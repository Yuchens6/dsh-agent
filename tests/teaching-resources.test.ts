import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {AgentDefinition,TeachingCommand,TeachingOperation,type TeachingVersion} from "@dsh-agent/contracts";
import {TeachingStore} from "../qinghe-design/src/index.js";
import {RunRepository} from "../dsh-agent-run-control/src/repository.js";
import {serviceDatabase} from "./workspace-catalog-helpers.js";
import {alice,bob,otherTenant} from "./helpers.js";

const scope={edition:"人教版",volume:"下册",grade:"七年级",unit:"一",subject:"英语"};
const verify={action:"verify",scope,evidence:[{scope,documentId:"英语",version:"2026",page:"p.6",quote:"Interview."}]};
const unitTask={action:"task",minutes:45,lesson:null,classroomId:null};
const ref=({id,version}:{id:string;version:number})=>({id,version});
async function setup(t:TestContext){
  const {db,pg}=await serviceDatabase("run_control");t.after(()=>pg.close());
  const repo=new RunRepository(db),ws=randomUUID();
  let board=await repo.teaching(alice,ws);
  const send=async (op:object,warning?:RegExp)=>{
    board=await repo.teaching(alice,ws,TeachingCommand.parse({revision:board.state.revision,...op}));
    if(warning)assert.match(board.warning??"",warning);else assert.equal(board.warning,undefined);
    return board;
  };
  await send(verify);
  await send(unitTask);
  const save=async(kind:string,options:object={},locked:string[]=[])=>{
    const draft={kind,title:kind,body:"正文",parts:[{id:"a",text:"提问",goals:["a"]}],citations:[board.state.evidence[0]!.id],...options};
    await send({action:"draft",draft,locked,taskId:board.state.tasks.at(-1)!.id});
    const v=board.state.nodes.find(n=>n.draft?.kind===kind)!.draft!;
    await send({action:"publish",...ref(v)});
    return ref(v);
  };
  const unit=await save("unit",{lessons:["一"],parts:[{id:"a",text:"学习"}]});
  return {repo,db,ws,send,save,unit,view:()=>board};
}
test("青禾画像按层级解析、仅本人可见、任务覆盖和记忆开关",async t=>{
  const {repo,db,ws,send,view}=await setup(t);
  const pref={action:"preference",layer:"teacher",key:"风格",value:"全局偏好"};
  await send(pref,/开启/);
  await repo.memories(alice,{action:"settings",enabled:true,requireApproval:true});
  await send(pref);
  await send({...pref,key:" 风格 "},/同名/);
  await send({...pref,key:"密码"},/敏感/);
  await send({...pref,expiresAt:new Date(0).toISOString()},/有效期/);
  const previous=ref(view().resources!.preferences[0]!);
  await send({...pref,previous,value:"新版偏好"});
  await send({action:"forgetPreference",...previous},/已变化/);
  for(const layer of ["subject","course","project","unit"])await send({...pref,layer,value:layer});
  await send({...pref,layer:"term",term:"秋",key:"学期",value:"仅秋季"});
  const c=(await send({action:"class",name:"一",term:"秋",profile:"学情"})).state.classes[0]!;
  await send({...pref,layer:"class",classroomId:c.id,value:"班级偏好"});
  const op={...unitTask,lesson:1,classroomId:c.id};
  const task=(await send(op)).state.tasks.at(-1)!;
  const definition=AgentDefinition.parse(JSON.parse(await readFile(new URL("../dsh-agent-catalog/definitions/qinghe-teaching.v1.json",import.meta.url),"utf8")));
  const invoke=async(role:string,id=task.id)=>JSON.stringify(await db.transaction(async tx=>
    (await TeachingStore.bind(tx,alice,ws,false)).invoke(id,role,{sourceTurnId:randomUUID(),runId:randomUUID()},
      TeachingOperation.parse({action:"context"}),async()=>false,definition)));
  assert.match(await invoke("designer"),/偏好冲突/);
  await send({action:"taskConditions",taskId:task.id,overrides:[{key:"风格",value:"班级偏好"}]});
  assert.match(await invoke("designer"),/班级偏好/);
  assert.match(await invoke("designer"),/仅秋季/);
  assert.doesNotMatch(await invoke("router"),/班级偏好|仅秋季|学情/);
  assert.doesNotMatch(await invoke("designer",view().state.tasks[0]!.id),/班级偏好|仅秋季/);
  const special=(await send({...op,overrides:[{key:"风格",value:"限本次"}]})).state.tasks.at(-1)!;
  assert.match(await invoke("designer",special.id),/限本次/);
  assert.doesNotMatch(await invoke("designer",special.id),/班级偏好/);
  for(const user of [bob,otherTenant])assert.equal((await repo.teaching(user,ws)).resources!.preferences.length,0);
  const cross=await repo.teaching(alice,randomUUID(),TeachingCommand.parse({...verify,revision:0}));
  assert.deepEqual(cross.resources!.preferences.map(p=>p.layer),["teacher","subject","term","course"]);
  await send({action:"taskConditions",taskId:task.id,overrides:[]});
  await repo.memories(alice,{action:"settings",enabled:false,requireApproval:true});
  assert.doesNotMatch(await invoke("designer"),/班级偏好|仅秋季/);
  await send({action:"forgetPreference",...ref(view().resources!.preferences[0]!)});
});
test("青禾资产跨项目复用需重选资料，版本冻结、归档和用户隔离",async t=>{
  const {repo,ws,send,view,unit,save}=await setup(t);
  const op={action:"saveAsset",source:unit,title:"提问",tags:["英语"]};
  const first=ref((await send(op)).resources!.assets[0]!);
  const newer=await save("unit",{lessons:["二"],parts:[{id:"a",text:"新版"}]});
  await send({...op,previous:first,source:newer});
  const latest=ref(view().resources!.assets[0]!);
  assert.equal(latest.version,2);
  await send({action:"assetState",...latest,favorite:true});
  const other=randomUUID();
  for(const user of [bob,otherTenant])await assert.rejects(repo.teachingAsset(user,other,first.id,1));
  const old=await repo.teachingAsset(alice,other,first.id,1);
  assert.equal(old.content.parts[0]!.text,"学习");
  assert.ok(!("citations" in old.content) && !("memories" in old.content));
  let target=await repo.teaching(alice,other,TeachingCommand.parse({...verify,revision:0}));
  assert.ok(target.resources!.assets[0]!.favorite);
  const post=async(op:object)=>target=await repo.teaching(alice,other,TeachingCommand.parse({...op,revision:target.state.revision}));
  await post({...unitTask,asset:first});
  const reuse={action:"reuseAsset",asset:first,taskId:target.state.tasks[0]!.id,citations:[target.state.evidence[0]!.id]};
  assert.match((await post({...reuse,citations:[view().state.evidence[0]!.id]})).warning!,/未核验/);
  const copied=(await post(reuse)).state.nodes[0]!.draft!;
  assert.deepEqual(copied.adoptedAsset,first);
  assert.deepEqual(copied.citations,reuse.citations);
  assert.match((await post(reuse)).warning!,/已有/);
  await send({action:"assetState",...latest,archived:true});
  assert.match((await post({...unitTask,asset:first})).warning!,/归档/);
});
test("青禾平行班只补缺失组合，批次原子性、标准独立、共享练习分叉与版本追溯",async t=>{
  const {repo,ws,send,view,save}=await setup(t);
  await send({...unitTask,lesson:1});
  await save("lesson");
  const plan=await save("plan",{parts:[{id:"a",text:"讨论",minutes:45,goals:["a"]}]},["a"]);
  const exercise=await save("exercise",{parts:[{id:"q",text:"提问",goals:["a"],answer:"A",explanation:"解析",difficulty:"中",knowledge:["问句"]}]});
  for(const name of ["一","二"])await send({action:"class",name,term:"秋",profile:name+"班学情"});
  const targets=view().state.classes.map(c=>({classroomId:c.id,standard:c.name+"班标准"}));
  const op={action:"derive",plan,exercise,targets};
  const revision=view().state.revision;
  await send({...op,targets:[targets[0],{classroomId:randomUUID(),standard:"无"}]},/不属于/);
  assert.equal(view().state.tasks.length,2);
  await send({...op,targets:targets.slice(0,1)});
  await send(op);
  assert.equal(view().state.revision,revision+2);
  await send(op,/已有/);
  const tasks=view().state.tasks.slice(2);
  assert.deepEqual(tasks.map(t=>t.standard),["一班标准","二班标准"]);
  for(const task of tasks){
    const v:TeachingVersion=view().state.nodes.find(n=>n.draft?.taskId===task.id)!.draft!;
    assert.deepEqual(v.locked,["a"]);
    assert.deepEqual((await repo.teachingVersion(alice,ws,v.version)).copiedFrom,plan);
    await send({action:"publish",...ref(v)});
  }
  const taskId=tasks[0]!.id;
  await send({action:"draft",taskId,draft:{kind:"report",title:"报告",body:"说明",
    parts:[{id:"r",text:"检查",goals:["a"]}],citations:[view().state.evidence[0]!.id]}});
  const report=view().state.nodes.at(-1)!.draft!;
  assert.deepEqual(report.inputs.at(-1),exercise);
  await send({action:"publish",...ref(report)});
  await send({action:"forkExercise",taskId,exercise});
  const fork=view().state.nodes.at(-1)!.draft!;
  assert.deepEqual(fork.copiedFrom,exercise);
  await send({action:"publish",...ref(fork)});
  assert.ok(view().state.nodes.find(n=>n.id===report.id)!.stale.length);
  assert.equal(view().state.tasks[2]!.sharedExercise,undefined);
  assert.deepEqual(view().state.tasks[3]!.sharedExercise,exercise);
  const common=view().state.nodes.find(n=>n.id===exercise.id)!.current!;
  await send({action:"draft",taskId:common.taskId,draft:{kind:"exercise",title:"新版",body:"升级",
    parts:common.parts,citations:common.citations}});
  const newer=ref(view().state.nodes.find(n=>n.id===exercise.id)!.draft!);
  await send({action:"publish",...newer});
  assert.deepEqual(view().state.tasks[3]!.sharedExercise,exercise);
  await send({action:"refreshExercise",taskId:tasks[1]!.id,exercise:newer});
  assert.deepEqual(view().state.tasks[3]!.sharedExercise,newer);
});
