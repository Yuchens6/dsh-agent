import { isDeepStrictEqual as same } from "node:util";
import type { TeachingDraft, TeachingNode, TeachingState, TeachingTask, TeachingVersion } from "@dsh-agent/contracts";

import { dependentIds, dependencyOrder, legacyPolicy, type ApplicationPolicy } from "@dsh-agent/contracts";
export const policyOf=(s:TeachingState)=>s.application?.policy ?? legacyPolicy;
function spec(s:TeachingState,kind:string) {
  const item=policyOf(s).objects.find(o=>o.id===kind);
  check(item,"未配置此产物类型 "+kind);
  return item;
}
type Kind = TeachingDraft["kind"];
export class Blocked extends Error {}
export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Blocked(reason);
}
export function objectId(s:TeachingState,kind:Kind, task:TeachingTask) {
  const {scope}=spec(s,kind);
  if(scope==="unit") return kind;
  check(task.lesson,"请先指定课时");
  if(scope==="lesson") return kind+":"+task.lesson;
  return [kind,task.lesson,task.classroomId ?? "default"].join(":");
}
export const ref = (v:TeachingVersion) => ({id:v.id,version:v.version});
export const find = (s:TeachingState,id:string) => s.nodes.find(n=>n.id===id);
export function visible(s:TeachingState,task:TeachingTask) {
  const ids=new Set(policyOf(s).objects.filter(o=>task.lesson || o.scope==="unit").map(o=>objectId(s,o.id,task)));
  return s.nodes.filter(n=>ids.has(n.id));
}
export function materials(s:TeachingState,task:TeachingTask) {
  return s.evidence.filter(e=>!task.lesson || !e.lesson || e.lesson===task.lesson);
}
export function affected(s:TeachingState,root:string) {
  const ids=dependentIds(s.nodes,root,n=>[n.current,n.draft].flatMap(v=>v?.inputs.map(i=>i.id)??[]));
  return s.nodes.filter(n=>ids.has(n.id));
}
// Walk from changed upstream anchors to activities, questions and page IDs. With only
// a body/title change the whole dependent object remains a review candidate.
export function traceImpact(s:TeachingState,root:TeachingNode) {
  const old=root.current, next=root.draft;
  const changed=new Set<string>();
  if(old && next) {
    for(const part of [...old.parts,...next.parts]) {
      if(!same(old.parts.find(p=>p.id===part.id),next.parts.find(p=>p.id===part.id))) changed.add(part.id);
    }
  }
  // Whole-document changes can affect every anchor, even when some parts also changed.
  if(old && next && (old.body!==next.body || old.title!==next.title || !same(old.lessons,next.lessons) ||
      !same(old.values,next.values) || !same(old.citations,next.citations)))changed.clear();
  if(old && next && next.parts.some(p=>!old.parts.some(before=>before.id===p.id)))changed.clear();
  const mapped=new Map([[root.id,changed]]);
  const downstream=affected(s,root.id);
  // A deck can depend both directly on a goal and indirectly via its lesson plan.
  for(const kind of dependencyOrder(policyOf(s).objects)!) {
    for(const node of downstream) {
      const v=(node.current ?? node.draft)!;
      if(v.kind!==kind) continue;
      const selected=new Set<string>();
      for(const input of v.inputs) {
        const anchors=mapped.get(input.id);
        if(!anchors) continue;
        const goals=input.id===v.inputs[0]?.id;
        const activities=input.id.split(":")[0]===spec(s,kind).activityFrom;
        // Secondary dependencies without a part mapping need whole-object review.
        for(const p of v.parts) {
          if(!anchors.size || (!goals && !activities) || (goals && p.goals.some(g=>anchors.has(g))) ||
              (activities && p.activity && anchors.has(p.activity))) selected.add(p.id);
        }
      }
      if(selected.size)mapped.set(node.id,selected);
    }
  }
  return downstream.filter(n=>mapped.has(n.id)).map(n=>({...ref((n.current ?? n.draft)!),parts:[...mapped.get(n.id)??[]]}));
}
export const impacts = (s:TeachingState) => s.nodes.filter(n=>n.draft && n.current).map(n=>({
  id:n.id,affected:traceImpact(s,n)
}));

// The server derives all edges. An agent cannot attach another class or omit a prerequisite.
function dependencies(s:TeachingState,task:TeachingTask,kind:Kind) {
  return spec(s,kind).parents.map(k=>{
    const node=find(s,objectId(s,k,task));
    if(k==="exercise" && !node && task.sharedExercise){
      const shared=find(s,task.sharedExercise.id);
      check(shared?.current && !shared.stale.length && !shared.draft && shared.current.version===task.sharedExercise.version,
        "共用练习已变化，请确认版本后再生成下游内容");
      return shared.current;
    }
    const draft = spec(s,k).allowDraftInput ? node?.draft : undefined;
    const parent = draft ?? node?.current;
    check(parent && node,"请先确认上游契约或生成前置草稿 "+k);
    check(!node.draft || draft,"上游契约正在修改，请先处理草稿 "+k);
    check(!node.stale.length || draft,"请先同步上游 "+k);
    if (draft) {
      check(draft.taskId===task.id,"另一任务的草稿需先确认");
      check(draft.inputs.every(i=>{
        const p=find(s,i.id);
        return (p?.draft ?? p?.current)?.version===i.version;
      }),"上游草稿已变化");
    }
    return parent;
  });
}
export function coverage(parent:TeachingVersion,child:TeachingDraft) {
  return parent.parts.map(goal=>({goal:goal.id,coveredBy:child.parts.filter(p=>p.goals.includes(goal.id)).map(p=>p.id)}));
}
function validate(rule:ApplicationPolicy["objects"][number],d:TeachingDraft, task:TeachingTask, inputs:TeachingVersion[]) {
  check(new Set(d.parts.map(p=>p.id)).size===d.parts.length,"片段标识重复");
  const unit=d.kind==="unit";
  check(unit ? d.lessons?.length : !d.lessons,"仅单元必须包含课时安排");
  for(const key of Object.keys(d.values??{})) check(rule.fields.some(f=>f.key===key),"未知字段 "+key);
  for(const f of rule.fields) {
    const v=d.values?.[f.key];
    check(v===undefined ? !f.required : typeof v===(f.type==="text"?"string":f.type),"请检查字段 "+f.label);
  }
  check((rule.scope==="unit") === !task.lesson,"任务范围与产物不一致");
  if (rule.scope!=="variant") check(!task.classroomId,"共用契约不能带入班级画像");
  if (d.kind==="lesson") check(task.lesson!<=inputs[0]!.lessons!.length,"课时超出单元范围");
  if(rule.duration) check(d.parts.every(p=>p.minutes) && d.parts.reduce((a,p)=>a+p.minutes!,0)===task.minutes,
    "每个活动须填写分钟数，合计应等于任务时长");
  if(rule.answers) check(d.parts.every(p=>p.answer && p.explanation && p.difficulty && p.knowledge.length),
    "每题都需要答案、解析、难度和知识点");
  if(rule.activityFrom) {
    const source=inputs.find(i=>i.kind===rule.activityFrom);
    check(d.parts.every(p=>source?.parts.some(a=>a.id===p.activity)),"片段必须关联有效的活动编号");
  }
  if (!inputs.length) return [];
  const parent=inputs[0]!;
  check(d.parts.every(p=>p.goals.every(g=>parent.parts.some(o=>o.id===g))),"引用了不存在的目标");
  // A single lesson may teach a subset of the unit. Check unit-wide coverage across lessons.
  if(rule.coverage==="off") return [];
  const missing=rule.coverage==="partial" ? [] : coverage(parent,d).filter(g=>!g.coveredBy.length);
  return [...missing.map(g=>"未覆盖目标 "+g.goal),
    ...d.parts.filter(p=>!p.goals.length).map(p=>"未映射片段 "+p.id)];
}
export type Origin={sourceTurnId:string;runId:string};
export function propose(s:TeachingState,task:TeachingTask,d:TeachingDraft,locked:string[],origin?:Origin) {
  check(!task.closed,"任务已结束");
  const id=objectId(s,d.kind,task);
  const node:TeachingNode=find(s,id) ?? {id,stale:[]};
  check(!origin || !node.draft,"已有待确认草稿，请教师先处理");
  const before=node.current;
  const inputs=dependencies(s,task,d.kind);
  const rule=spec(s,d.kind);
  const problems=validate(rule,d,task,inputs);
  const issues=rule.coverage==="warn"?[]:problems;
  check(d.citations.every(id=>materials(s,task).some(e=>e.id===id)),"资料未核验或超出当前课时范围");
  if (origin && before) {
    for(const id of before.locked) check(same(before.parts.find(p=>p.id===id),d.parts.find(p=>p.id===id)),"禁止修改锁定片段 "+id);
    locked=before.locked;
  }
  check(locked.every(id=>d.parts.some(p=>p.id===id)),"锁定片段不存在");
  const previous=node.draft ?? node.current;
  const source=origin ?? (previous?.sourceTurnId ? {sourceTurnId:previous.sourceTurnId,runId:previous.runId} : {});
  const version:TeachingVersion={...d,id,version:s.revision+1,base:before?.version ?? 0,inputs:inputs.map(ref),
    createdAt:new Date().toISOString(),taskId:task.id,locked,issues,...(rule.coverage==="warn"?{warnings:problems}:{}),...source};
  if(origin)version.proposalVersion=version.version;
  else if(node.draft?.proposalVersion)version.proposalVersion=node.draft.proposalVersion;
  if(previous?.copiedFrom)version.copiedFrom=previous.copiedFrom;
  if(previous?.adoptedAsset)version.adoptedAsset=previous.adoptedAsset;
  if(previous?.profileInputs)version.profileInputs=previous.profileInputs;
  if(!node.draft && !before) s.nodes.push(node);
  delete node.reviewedVersion;
  node.draft=version;
  return version;
}
export function decide(s:TeachingState, id:string,version:number,publish:boolean) {
  const node=find(s,id), draft=node?.draft;
  check(node && draft && draft.version===version,"草稿已变化，请刷新");
  if (!publish) {delete node.reviewedVersion;delete node.draft; if(!node.current) s.nodes=s.nodes.filter(n=>n!==node); return draft;}
  check(!spec(s,draft.kind).review || node.reviewedVersion===version,"请先复核此版本");
  check((node.current?.version ?? 0)===draft.base,"正式版本已变化");
  for(const input of draft.inputs) {
    if(input.id.startsWith("exercise:") && input.id.endsWith(":default")){
      const task=s.tasks.find(t=>t.id===draft.taskId);
      check(!task?.classroomId || same(task.sharedExercise,input),"班级练习已变更，请重新生成");
    }
    const p=find(s,input.id);
    check(p?.current?.version===input.version && !p.stale.length && !p.draft,"上游已变化或尚未发布，请按依赖顺序确认或重新生成");
  }
  check(!draft.issues.length,"请先修复目标覆盖问题");
  if(draft.kind==="unit") {
    check(!s.nodes.some(n=>n.id.startsWith("lesson:") && Number(n.id.split(":")[1])>draft.lessons!.length),
      "缩减课时会使已有课时失去归属，请调整安排");
  }
  const previous=node.current;
  const changes=previous?traceImpact(s,node):[];
  if(draft.kind==="exercise"){
    for(const task of s.tasks){
      if(!task.sharedExercise || objectId(s,"exercise",task)!==id)continue;
      const shared=task.sharedExercise;
      for(const n of s.nodes){
        const v=n.current;
        if(v?.taskId===task.id && v.inputs.some(i=>i.id===shared.id)){
          n.stale=[...n.stale.filter(i=>i.id!==shared.id),ref(draft)];
          delete n.reviewedVersion;
          for(const child of affected(s,n.id)){
            if(child.current && !child.stale.some(i=>i.id===id))child.stale.push(ref(draft));
            delete child.reviewedVersion;
          }
        }
      }
      delete task.sharedExercise;
    }
  }
  node.current={...draft,approvedAt:new Date().toISOString()};
  delete node.reviewedVersion;
  delete node.draft;
  node.stale=[];
  for(const change of changes) {
    const child=find(s,change.id)!;
    if(!child.current)continue;
    const prior=child.stale.find(r=>r.id===id);
    const parts=prior && (!prior.parts?.length || !change.parts.length)?[]:[...new Set([...(prior?.parts??[]),...change.parts])];
    child.stale=child.stale.filter(r=>r.id!==id);
    child.stale.push({...ref(node.current),parts});
    delete child.reviewedVersion;
  }
  return node.current;
}

function asDraft(v:TeachingVersion):TeachingDraft {
  const {kind,title,body,values,parts,citations,lessons,memories}=v;
  return {kind,title,body,parts,citations,memories,...(values?{values}:{}),...(lessons?{lessons}:{})};
}
export function patchParts(s:TeachingState,task:TeachingTask,node:TeachingNode,patch:TeachingDraft["parts"],origin:Origin){
  const base=node.current;
  check(base && node.stale.length,"仅可同步已发布且待同步的对象");
  check(objectId(s,base.kind,task)===node.id,"任务范围不符");
  const allowed=node.stale.every(i=>i.parts?.length)?new Set(node.stale.flatMap(i=>i.parts!)):null;
  const replacements=new Map(patch.map(p=>[p.id,p]));
  check(replacements.size===patch.length,"片段标识重复");
  for(const part of patch){
    check(base.parts.some(p=>p.id===part.id),"不存在的片段 "+part.id);
    check(!base.locked.includes(part.id),"禁止修改锁定片段 "+part.id);
    check(!allowed || allowed.has(part.id),"片段不在影响范围内 "+part.id);
  }
  const parts=base.parts.map(p=>replacements.get(p.id)??p);
  const changed=parts.filter((p,i)=>!same(p,base.parts[i])).map(p=>p.id);
  check(changed.length,"没有片段变化");
  const result=propose(s,task,{...asDraft(base),parts},base.locked,origin);
  result.sync={changed,retained:[]};
  return result;
}

// Selecting a subset creates a fresh draft against the same exact upstream versions.
// It never grants approval or silently rebases a proposal onto a newer parent.
export function selectParts(s:TeachingState,task:TeachingTask,node:TeachingNode,ids:string[]){
  const draft=node.draft,base=node.current;
  check(draft?.sync && base && draft.base===base.version,"同步草稿已失效");
  const selected=new Set(ids);
  check(selected.size===ids.length && ids.every(id=>draft.sync!.changed.includes(id)),"只能选择此次提议中的片段");
  check(same(dependencies(s,task,draft.kind).map(ref),draft.inputs),"上游版本已变化，请重新生成同步建议");
  const parts=base.parts.map(p=>selected.has(p.id)?draft.parts.find(a=>a.id===p.id)!:p);
  const result=propose(s,task,{...asDraft(base),parts},base.locked);
  result.sync={changed:ids,retained:[...draft.sync.retained,...draft.sync.changed.filter(id=>!selected.has(id))]};
  return result;
}
