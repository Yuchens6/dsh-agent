import {dependentIds} from "@dsh-agent/contracts";
import {randomUUID} from "node:crypto";
import type {ObjectCommand,ObjectDraft,ObjectPolicy,ObjectVersion,ObjectView,ProjectObject,ProjectTask} from "@dsh-agent/contracts";

export class ObjectConflict extends Error {}
export function ensure(condition:unknown,message:string):asserts condition {
  if(!condition)throw new ObjectConflict(message);
}
type Rule=ObjectPolicy["objects"][number]["rules"][number];
function passes(rule:Rule,actual:ObjectDraft["values"][string]|undefined){
  switch(rule.operator){
    case "present":return actual!==undefined;
    case "equals":return actual===rule.expected;
    case "contains":return typeof actual==="string" && actual.includes(String(rule.expected));
    case "min":return typeof actual==="number" && actual>=Number(rule.expected);
    case "max":return typeof actual==="number" && actual<=Number(rule.expected);
  }
}
export const typeOf=(p:ObjectPolicy,kind:string)=>{
  const type=p.objects.find(o=>o.id===kind);
  ensure(type,"此对象类型未注册");
  return type;
};
function validate(p:ObjectPolicy,d:ObjectDraft){
  const type=typeOf(p,d.kind);
  const fields=new Map(type.fields.map(f=>[f.key,f]));
  for(const [key,value] of Object.entries(d.values)){
    const field=fields.get(key);
    ensure(field && typeof value===(field.type==="text"?"string":field.type),"未知字段或类型错误 · "+key);
  }
  for(const f of type.fields)ensure(!f.required || Object.hasOwn(d.values,f.key),"请填写"+f.label);
  const warnings:string[]=[],blocks:string[]=[];
  for(const rule of type.rules)if(!passes(rule,d.values[rule.field])){
    ensure(rule.level!=="draft",rule.message);
    (rule.level==="warn"?warnings:blocks).push(rule.message);
  }
  return {warnings,blocks};
}

// Only propagating relations invalidate dependents. References point at immutable versions.
export function affected(p:ObjectPolicy,nodes:ProjectObject[],root:string){
  const propagate=new Set(p.relations.filter(r=>r.propagate).map(r=>r.id));
  return dependentIds(nodes,root,node=>node.current?.links.filter(l=>propagate.has(l.relation)).map(l=>l.target)??[]);
}
function checkLinks(p:ObjectPolicy,nodes:ProjectObject[],id:string,d:ObjectDraft){
  const byId=new Map(nodes.map(n=>[n.id,n]));
  const rules=p.relations.filter(r=>r.from===d.kind);
  const counts=new Map<string,number>(),seen=new Set<string>();
  const downstream=affected(p,nodes,id);
  for(const link of d.links){
    const r=rules.find(r=>r.id===link.relation);
    const target=byId.get(link.target);
    ensure(r && target?.current && target.current.kind===r.to && target.id!==id,"引用不存在或类型不符");
    ensure(!r.propagate || !downstream.has(target.id),"此依赖会形成循环");
    ensure(target.current.version===link.version && (!r.propagate || !target.stale.length),"引用版本已变化或待同步，请重新选择");
    ensure(!link.field || Object.hasOwn(target.current.values,link.field),"引用的目标字段不存在");
    const key=[link.relation,link.target,link.field].join(":");
    ensure(!seen.has(key),"重复引用");seen.add(key);
    counts.set(r.id,(counts.get(r.id)??0)+1);
  }
  for(const r of rules){
    const count=counts.get(r.id)??0;
    ensure(count>=r.minimum && count<=r.maximum,r.label+" 需要 "+r.minimum+"–"+r.maximum+" 条引用");
  }
}
type Status=ProjectTask["status"];
const transitions:Record<Status,Status[]>={
  pending:["active","cancelled"],active:["waiting","failed","completed","cancelled"],
  waiting:["active","completed","cancelled"],failed:["active","cancelled"],completed:[],cancelled:[],expired:["cancelled"]
};
export function expire(tasks:ProjectTask[],now:string){
  for(const task of tasks){
    if(task.due && Date.parse(task.due)<=Date.parse(now) && !["completed","cancelled"].includes(task.status))
      task.status="expired";
  }
}
type Origin={taskId:string;runId:string;messageId:string};
export type Mutation={id:string;summary:string;nodes?:ProjectObject[];remove?:boolean;task?:ProjectTask;version?:ObjectVersion};
export function changeObject(s:ObjectView,c:Exclude<ObjectCommand,{action:"bind"}>,origin?:Origin):Mutation{
  ensure(s.binding,"请先绑定应用");
  const p=s.binding.policy,now=new Date().toISOString();
  const find=(id:string)=>s.nodes.find(n=>n.id===id);
  if(c.action==="task"){
    ensure(!c.objectId || find(c.objectId),"任务关联对象不存在");
    ensure(!c.due || Date.parse(c.due)>Date.parse(now),"截止时间必须晚于当前时间");
    const {action,revision,...fields}=c;
    const task:ProjectTask={...fields,id:randomUUID(),status:"pending",updatedAt:now};
    s.tasks.unshift(task);
    return {id:task.id,summary:task.title,task};
  }
  if(c.action==="transition"){
    const task=s.tasks.find(t=>t.id===c.id);
    ensure(task && transitions[task.status].includes(c.status),"当前任务状态不允许该操作");
    task.status=c.status;task.note=c.note;task.updatedAt=now;
    return {id:task.id,summary:task.title+" · "+task.status,task};
  }
  if(c.action==="draft"){
    const node:ProjectObject|undefined=c.id?find(c.id):{id:randomUUID(),approved:[],stale:[]};
    ensure(node,"对象不存在");
    const previous=node.draft??node.current;
    ensure(!previous || previous.kind===c.draft.kind,"不能修改已有对象类型");
    ensure(!origin || !node.draft,"已有草稿，请先由用户处理");
    checkLinks(p,s.nodes,node.id,c.draft);
    const result=validate(p,c.draft);
    const source=origin??(previous?.runId?{taskId:previous.taskId,messageId:previous.messageId,runId:previous.runId}:{});
    node.draft={...c.draft,...result,...source,version:s.revision+1,base:node.current?.version??0,at:now};
    node.approved=[];
    if(!c.id)s.nodes.push(node);
    return {id:node.id,version:node.draft,summary:node.draft.title,nodes:[node]};
  }
  const node=find(c.id),draft=node?.draft;
  ensure(node && draft && draft.version===c.version,"草稿已变更");
  const mutation:Mutation={id:c.id,summary:draft.title,nodes:[node],version:draft};
  if(c.action==="reject"){
    delete node.draft;node.approved=[];
    if(!node.current){
      ensure(!s.tasks.some(t=>t.objectId===node.id && !["cancelled","completed","expired"].includes(t.status)),"请先结束关联任务");
      s.nodes=s.nodes.filter(n=>n!==node);mutation.remove=true;
    }
    return mutation;
  }
  ensure(!draft.blocks.length,draft.blocks.join("、"));
  ensure((node.current?.version??0)===draft.base,"发布基线已变化");
  checkLinks(p,s.nodes,node.id,draft);
  const stage=typeOf(p,draft.kind).approvals[node.approved.length];
  if(c.action==="approve"){
    ensure(stage,"没有待确认环节");node.approved.push(stage);
    mutation.summary+=" · "+stage;return mutation;
  }
  ensure(!stage,"请先完成 "+stage);
  if(node.current){
    const ids=affected(p,s.nodes,node.id);
    for(const child of s.nodes)if(ids.has(child.id)&&!child.stale.includes(node.id)){
      child.stale.push(node.id);mutation.nodes!.push(child);
    }
  }
  node.current=draft;delete node.draft;node.approved=[];node.stale=[];
  return mutation;
}
