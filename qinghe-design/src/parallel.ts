import {randomUUID} from "node:crypto";
import type {TeachingCommand,TeachingState,TeachingTask,TeachingVersion} from "@dsh-agent/contracts";
import {check,find,objectId,propose,ref} from "./network.js";
import {published,template} from "./resources.js";

function common(s:TeachingState,task:TeachingTask,id:{id:string;version:number},kind:string){
  const v=published(s,id);
  check(task.lesson && v.kind===kind && v.id===objectId(s,kind,{...task,classroomId:null}),"请选择同课时的共用正式版本");
  return v;
}
function copy(s:TeachingState,task:TeachingTask,v:TeachingVersion){
  const name=s.classes.find(c=>c.id===task.classroomId)!.name;
  const title=Array.from(name+" · "+v.title).slice(0,80).join("");
  const draft=propose(s,task,{...template(v),title,citations:v.citations,memories:[]},v.locked);
  draft.copiedFrom=ref(v);
  return draft;
}
// Validate the entire batch on a private snapshot before appending any ledger events.
export function derive(state:TeachingState,op:Extract<TeachingCommand,{action:"derive"}>){
  const s=structuredClone(state);
  const source=published(s,op.plan);
  const base=s.tasks.find(t=>t.id===source.taskId);
  check(base && !base.classroomId,"仅可派生共用教案");
  common(s,base,op.plan,"plan");
  if(op.exercise)common(s,base,op.exercise,"exercise");
  const seen=new Set<string>();
  const batch=[];
  for(const {classroomId,standard} of op.targets){
    check(s.classes.some(c=>c.id===classroomId) && !seen.has(classroomId),"班级重复或不属于本项目");
    seen.add(classroomId);
    const task:TeachingTask={id:randomUUID(),classroomId,lesson:base.lesson,minutes:base.minutes,closed:false,
      derivedFrom:op.plan,standard,sharedExercise:op.exercise};
    if(find(s,objectId(s,"plan",task)))continue;
    check(!op.exercise || !find(s,objectId(s,"exercise",task)),"班级已有独立练习");
    const draft=copy(s,task,source);
    batch.push({task,node:find(s,draft.id)!,version:draft});
    s.revision++;
  }
  check(batch.length,"所选班级都已有教案");
  return batch;
}
export function exerciseChange(s:TeachingState,task:TeachingTask,op:Extract<TeachingCommand,{action:"refreshExercise"|"forkExercise"}>){
  const shared=task.sharedExercise;
  check(task.classroomId && shared && shared.id===op.exercise.id,"该任务未关联共用练习");
  check(!find(s,objectId(s,"exercise",task)),"班级已有独立练习或草稿");
  const v=common(s,task,op.exercise,"exercise");
  if(op.action==="refreshExercise"){
    check(shared.version<v.version,"当前已是最新版本");
    task.sharedExercise=op.exercise;
    return {taskId:task.id,exercise:op.exercise};
  }
  check(shared.version===v.version,"请先确认共用练习的新版本");
  return {version:copy(s,task,v)};
}
