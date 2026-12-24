import {randomUUID} from "node:crypto";
import type {Sql} from "@dsh-agent/database";
import type {TeachingCommand,TeachingOperation,TeachingState,TeachingTask,TeachingVersion} from "@dsh-agent/contracts";
import {check,find,materials,policyOf,ref,type Origin} from "./network.js";

const normalized=(s:string)=>s.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu," ");
type Candidates=NonNullable<TeachingOperation["points"]>;

export function addPoints(s:TeachingState,points:Candidates,task?:TeachingTask,origin?:Origin,returnedIds:string[]=[]){
  const permitted=new Set((task?materials(s,task):s.evidence).map(e=>e.id));
  const entries=s.points??[];
  const key=(p:Candidates[number])=>JSON.stringify([p.evidenceId,normalized(p.name),normalized(p.category)]);
  const returned=new Map(entries.filter(p=>p.status==="rejected" && returnedIds.includes(p.id)).map(p=>[key(p),p]));
  const seen=new Set(entries.filter(p=>!returned.has(key(p))).map(key));
  const added=[];
  for(const p of points){
    check(permitted.has(p.evidenceId),"知识点必须来自当前范围的已核验资料");
    if(seen.has(key(p)))continue;
    seen.add(key(p));
    const rejected=returned.get(key(p));
    const candidate={...p,id:rejected?.id??randomUUID(),status:"pending" as const,createdAt:new Date().toISOString(),...origin};
    added.push(candidate);
  }
  check(added.length,"对应证据下的同类知识点已登记");
  const replacements=new Map(added.map(p=>[p.id,p]));
  const existing=new Set(entries.map(p=>p.id));
  s.points=[...entries.map(p=>replacements.get(p.id)??p),...added.filter(p=>!existing.has(p.id))];
  return {points:added};
}
export function correctPoint(s:TeachingState,op:Extract<TeachingCommand,{action:"correctPoint"}>){
  const p=s.points?.find(p=>p.id===op.id);
  check(p && p.status!=="approved","请先重新打开已通过的知识点");
  check(s.evidence.some(e=>e.id===op.evidenceId),"请选择当前项目已核验的证据");
  check(!s.points?.some(other=>other.id!==p.id && other.evidenceId===op.evidenceId &&
    normalized(other.name)===normalized(op.name) && normalized(other.category)===normalized(op.category)),
    "对应证据下的同类知识点已登记");
  const {action,revision,id,...edits}=op;
  Object.assign(p,edits,{status:"pending"});
  delete p.reviewedAt;
  delete p.reason;
  return {pointId:id,edits};
}
export function approvedPoints(s:TeachingState,t:TeachingTask){
  const ids=new Set(materials(s,t).map(e=>e.id));
  return (s.points??[]).filter(p=>p.status==="approved" && ids.has(p.evidenceId))
    .map(({name,category,description,evidenceId,id})=>({id,name,category,description,evidenceId}));
}
export function reviewPoints(s:TeachingState,op:Extract<TeachingCommand,{action:"reviewPoints"}>){
  const selected=(s.points??[]).filter(p=>op.ids.includes(p.id));
  check(selected.length===op.ids.length && selected.every(p=>op.decision==="reopen"?p.status!=="pending":p.status==="pending"),
    "知识点重复、不存在或已处理");
  check(op.decision!=="reject" || op.reason,"请填写退回原因");
  for(const p of selected){
    p.status=op.decision==="approve"?"approved":op.decision==="reject"?"rejected":"pending";
    p.reviewedAt=new Date().toISOString();
    p.reason=op.reason;
  }
  return {decision:op.decision,ids:op.ids,reason:op.reason};
}
export function feedback(s:TeachingState,op:Extract<TeachingCommand,{action:"feedback"|"resolveFeedback"}>){
  if(op.action==="resolveFeedback"){
    const ticket=s.feedback?.find(f=>f.ticketId===op.ticketId);
    check(ticket && !ticket.resolvedAt,"问题不存在或已经处理");
    ticket.resolvedAt=new Date().toISOString();
    ticket.resolution=op.resolution;
    return {ticketId:op.ticketId,resolution:op.resolution};
  }
  const node=find(s,op.id);
  const v=[node?.draft,node?.current].find(v=>v?.version===op.version);
  check(v,"请选择有效的产物版本");
  check(!op.partId || v.parts.some(p=>p.id===op.partId),"片段不属于此版本");
  check(op.category==="citation"?op.citationId && v.citations.includes(op.citationId):!op.citationId,
    "错误引用必须定位到该版本实际采用的资料");
  const {action,revision,...detail}=op;
  const entry={...detail,ticketId:randomUUID(),createdAt:new Date().toISOString()};
  (s.feedback??=[]).push(entry);
  if(node?.reviewedVersion===v.version)delete node.reviewedVersion;
  return {finding:entry};
}

export function gaps(s:TeachingState){
  const result:{id:string;version:number;goal:string;text:string;reason:string}[]=[];
  const versions=s.nodes.flatMap(n=>n.draft??n.current??[]);
  const rules=policyOf(s).objects;
  function report(source:TeachingVersion,goal:TeachingVersion["parts"][number],reason:string){
    result.push({...ref(source),goal:goal.id,text:goal.text,reason});
  }
  for(const v of versions){
    const rule=rules.find(o=>o.id===v.kind);
    if(v.kind==="unit"){
      const mapped=new Set(versions.filter(l=>l.kind==="lesson" && l.inputs[0]?.version===v.version).flatMap(l=>l.parts.flatMap(p=>p.goals)));
      for(const g of v.parts)if(!mapped.has(g.id))report(v,g,"未关联到当前版本的课时");
    }else if(v.inputs.length && rule && ["all","warn"].includes(rule.coverage)){
      const input=v.inputs[0]!,parent=find(s,input.id);
      const basedOn=[parent?.current,parent?.draft].find(p=>p?.version===input.version);
      const covered=new Set(v.parts.flatMap(p=>p.goals));
      for(const g of basedOn?.parts??[])if(!covered.has(g.id))report(v,g,rule.label+"未覆盖上游目标");
    }
    if(v.kind==="lesson" && rules.some(o=>o.id==="exercise") &&
      !versions.some(child=>child.kind==="exercise" && child.inputs.some(i=>i.id===v.id && i.version===v.version))){
      for(const g of v.parts)report(v,g,"当前课时版本尚未关联练习");
    }
  }
  return result;
}

// Count final decisions, not visits or retries. No teacher text is sent to a separate tracking system.
export async function decisions(tx:Sql,args:string[],s:TeachingState,legacy:boolean){
  const data={published:0,rejected:0,adopted:0,declined:0,revised:0};
  if(!s.revision)return data;
  const from=legacy?"run_control.qinghe_versions":"run_control.object_history";
  const v=legacy?"change->'version'":"snapshot->'version'";
  const rows=await tx.query("SELECT action,("+v+"->>'proposalVersion') IS NOT NULL AS model,"+
    "("+v+"->>'proposalVersion')<>("+v+"->>'version') AS revised,count(*)::int AS count FROM "+from+
    " WHERE tenant_id=$1 AND owner_uid=$2 AND workspace_id=$3"+(legacy?"":" AND space=$4")+
    " AND action IN ('publish','reject') GROUP BY 1,2,3",legacy?args.slice(0,3):args);
  for(const row of rows.rows){
    const count=Number(row.count);
    if(row.action==="publish"){
      data.published+=count;
      if(row.model)data.adopted+=count;
      if(row.revised)data.revised+=count;
    }else{
      data.rejected+=count;
      if(row.model)data.declined+=count;
    }
  }
  return data;
}

export function blockers(s:TeachingState,v:TeachingVersion){
  return (s.feedback??[]).filter(f=>!f.resolvedAt && f.id===v.id &&
    (f.version===v.version || f.category!=="citation" || (f.citationId && v.citations.includes(f.citationId))));
}
export function countDecision(data:Awaited<ReturnType<typeof decisions>>,action:string,v?:TeachingVersion){
  if(!v)return;
  if(action==="publish"){
    data.published++;
    if(v.proposalVersion){
      data.adopted++;
      if(v.proposalVersion!==v.version)data.revised++;
    }
  }else if(action==="reject"){
    data.rejected++;
    if(v.proposalVersion)data.declined++;
  }
}
