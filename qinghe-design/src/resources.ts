import { randomUUID } from "node:crypto";
import { TeachingAsset, TeachingPreference, type MemoryPolicy, type StepAccess, type TeachingCommand,
  type TeachingState, type TeachingTask, type TeachingVersion } from "@dsh-agent/contracts";
import type { Sql } from "@dsh-agent/database";
import { MemoryStore, allowed, normalize, sensitive } from "@dsh-agent/memory/store";
import { check, find } from "./network.js";

type Ref={id:string;version:number};
type Pref=TeachingPreference;
type Layer=Pref["layer"];
const layers:Layer[]=["teacher","subject","term","course","project","unit","class"];
const own="tenant_id=$1 AND owner_uid=$2";
const versions=" FROM run_control.teaching_assets a JOIN run_control.teaching_asset_versions v "+
  "ON v.tenant_id=a.tenant_id AND v.owner_uid=a.owner_uid AND v.id=a.id "+
  "WHERE a.tenant_id=$1 AND a.owner_uid=$2 ";
export const resourceRef=({id,version}:Ref)=>({id,version});
export function published(s:TeachingState,source:Ref) {
  const n=find(s,source.id);
  check(n?.current && n.current.version===source.version && !n.stale.length && !n.draft,"请选择最新且无需同步的正式版本");
  return n.current;
}
export function template(v:TeachingVersion,partId?:string) {
  const {kind,title,body,parts,values,lessons}=v;
  if(partId){
    const part=parts.find(p=>p.id===partId);
    check(part,"所选片段不存在");
    return {kind,title,body:part.text,parts:[part]};
  }
  return {kind,title,body,parts,values,lessons};
}
type Choice={key:string;value:string;layer:string;courseConflict?:string;overridden:string[];ref?:Ref};

export class TeacherResources {
  private owner:string[];
  private workspace:string;
  constructor(private tx:Sql,args:string[],private s:TeachingState) {
    this.owner=args.slice(0,2);
    this.workspace=args[2]!;
  }
  private async rows(sql:string,...params:unknown[]){
    return (await this.tx.query(sql,[...this.owner,...params])).rows;
  }
  private async enabled(){
    return (await MemoryStore.bind(this.tx,{tenantId:this.owner[0]!,uid:this.owner[1]!})).enabled();
  }
  private target(layer:Layer,term?:string,classId?:string) {
    const s=this.s,b=s.scope;
    if(!b)return;
    switch(layer){
      case "teacher":return "本人";
      case "subject":return b.subject;
      case "term":return term;
      case "course":return JSON.stringify([b.subject,b.edition,b.grade,b.volume]);
      case "project":return this.workspace;
      case "unit":return JSON.stringify([this.workspace,b.unit]);
      case "class":return s.classes.some(c=>c.id===classId)?JSON.stringify([this.workspace,classId]):undefined;
    }
  }
  private async preferences(){
    const rows=await this.rows("SELECT data FROM run_control.teaching_preferences WHERE "+own);
    return rows.map(r=>TeachingPreference.parse(r.data))
      .filter(p=>p.target===this.target(p.layer,p.term,p.classroomId))
      .sort((a,b)=>layers.indexOf(a.layer)-layers.indexOf(b.layer)||a.key.localeCompare(b.key));
  }
  private resolve(task:TeachingTask,preferences:Pref[]){
    const term=this.s.classes.find(c=>c.id===task.classroomId)?.term??task.term;
    const map=new Map<string,Choice>(),courses=new Map<string,string>();
    function add(key:string,value:string,layer:string,ref?:Ref){
      const k=normalize(key),old=map.get(k);
      if(layer==="course")courses.set(k,value);
      const courseConflict=layer==="class" && courses.get(k)!==value?courses.get(k):undefined;
      map.set(k,{key,value,layer,ref,courseConflict,overridden:old?[old.layer,...old.overridden]:[]});
    }
    for(const p of preferences){
      if(p.expiresAt && Date.parse(p.expiresAt)<=Date.now())continue;
      if(p.target===this.target(p.layer,term,task.classroomId??undefined))add(p.key,p.value,p.layer,resourceRef(p));
    }
    for(const o of task.overrides??[])add(o.key,o.value,"task");
    return [...map.values()];
  }
  async inputs(task:TeachingTask,access:StepAccess,policy?:MemoryPolicy){
    const recall=access.content && access.memory!==false && policy?.enabled && policy.autoRecall && await this.enabled();
    const preferences=recall && policy ? (await this.preferences()).filter(p=>
      (access.classroom || !["class","term"].includes(p.layer)) && allowed(policy,"教学偏好",p.key,p.value)):[];
    const resolved=access.content ? this.resolve(task,preferences):[];
    check(!resolved.some(c=>c.courseConflict),"班级与课程偏好冲突，请教师在备课任务中确认本次条件");
    const asset=access.content && task.asset ? await this.asset(task.asset):null;
    return {conditions:resolved.map(({ref,...c})=>c),profileInputs:resolved.flatMap(c=>c.ref?[c.ref]:[]),
      template:asset && !asset.info.archived?asset.content:undefined};
  }
  async view(){
    const enabled=await this.enabled(),preferences=await this.preferences();
    const assets=await this.rows("SELECT v.metadata,a.favorite,a.archived"+versions+"AND a.version=v.version ORDER BY a.favorite DESC,v.metadata->>'createdAt' DESC");
    return {enabled,preferences,assets:assets.map(r=>({...r.metadata as object,favorite:r.favorite,archived:r.archived})),
      conditions:this.s.tasks.filter(t=>!t.closed).map(t=>({taskId:t.id,
        items:this.resolve(t,enabled?preferences:[]).map(({ref,...item})=>item)}))};
  }
  async preference(op:Extract<TeachingCommand,{action:"preference"|"forgetPreference"}>){
    if(op.action==="forgetPreference"){
      const rows=await this.rows("DELETE FROM run_control.teaching_preferences WHERE "+own+" AND id=$3 AND version=$4 RETURNING id",op.id,op.version);
      check(rows.length,"偏好已变化或不存在");
      return {preference:resourceRef(op)};
    }
    check(await this.enabled(),"请先开启个人记忆");
    const {layer,term,classroomId,previous,key,value,expiresAt}=op;
    check((layer==="term")===!!term && (layer==="class")===!!classroomId,"请核对学期和班级范围");
    const target=this.target(layer,term,classroomId);
    check(target,"请先绑定教材并选择有效范围");
    check(!expiresAt || Date.parse(expiresAt)>Date.now(),"有效期须晚于当前时间");
    check(!sensitive([key,value,term].join(" ")),"请勿保存敏感凭证");
    const p=TeachingPreference.parse({layer,term,classroomId,key,value,expiresAt,target,
      id:previous?.id??randomUUID(),version:(previous?.version??0)+1});
    const args=[p.id,p.version,JSON.stringify([layer,target]),normalize(key),JSON.stringify(p)];
    const rows=await this.rows(previous?
      "UPDATE run_control.teaching_preferences SET version=$4::int,data=$7 WHERE "+own+" AND id=$3 AND version=$4::int-1 AND scope_key=$5 AND fact_key=$6 RETURNING id":
      "INSERT INTO run_control.teaching_preferences(tenant_id,owner_uid,id,version,scope_key,fact_key,data) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id",...args);
    check(rows.length,"已有同名偏好或版本发生变化，请刷新后编辑");
    return {preference:resourceRef(p)};
  }
  async asset(ref:Ref){
    const [r]=await this.rows("SELECT v.metadata,v.content,a.favorite,a.archived"+versions+"AND a.id=$3 AND v.version=$4",ref.id,ref.version);
    return r?TeachingAsset.parse({info:{...r.metadata as object,favorite:r.favorite,archived:r.archived},content:r.content}):null;
  }
  async active(ref:Ref){
    const asset=await this.asset(ref);
    check(asset && !asset.info.archived,"资产不存在或已归档");
    return asset;
  }
  async save(op:Extract<TeachingCommand,{action:"saveAsset"|"assetState"}>){
    if(op.action==="assetState"){
      check(op.favorite!==undefined || op.archived!==undefined,"请选择操作");
      const rows=await this.rows("UPDATE run_control.teaching_assets SET favorite=COALESCE($5,favorite),archived=COALESCE($6,archived) "+
        "WHERE "+own+" AND id=$3 AND version=$4 RETURNING id",op.id,op.version,op.favorite??null,op.archived??null);
      check(rows.length,"资产已变化或不存在");
      return {asset:resourceRef(op),favorite:op.favorite,archived:op.archived};
    }
    const v=published(this.s,op.source),content=template(v,op.partId);
    const {previous,title,tags}=op;
    const id=previous?.id??randomUUID(),version=(previous?.version??0)+1;
    const source={...op.source,workspaceId:this.workspace,partId:op.partId};
    const metadata={id,version,title,tags:[...new Set(tags)],kind:v.kind,source,createdAt:new Date().toISOString()};
    if(previous){
      const old=(await this.active(previous)).info.source;
      check(old.workspaceId===this.workspace && old.id===v.id && old.partId===op.partId && old.version<v.version,"仅可从相同来源的新正式版本更新资产");
      const rows=await this.rows("UPDATE run_control.teaching_assets SET version=version+1 WHERE "+own+" AND id=$3 AND version=$4 AND NOT archived RETURNING id",id,previous.version);
      check(rows.length,"资产版本已变化");
    }else await this.rows("INSERT INTO run_control.teaching_assets(tenant_id,owner_uid,id,version) VALUES($1,$2,$3,$4)",id,version);
    await this.rows("INSERT INTO run_control.teaching_asset_versions(tenant_id,owner_uid,id,version,metadata,content) VALUES($1,$2,$3,$4,$5,$6)",
      id,version,JSON.stringify(metadata),JSON.stringify(content));
    return {asset:{id,version},source};
  }
}
