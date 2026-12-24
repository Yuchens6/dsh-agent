import {createHash,randomUUID} from "node:crypto";
import {isDeepStrictEqual as same} from "node:util";
import {TeachingEvidence,TeachingShelf,type MaterialInput,type ShelfQuery,type TeachingCommand,type TeachingState} from "@dsh-agent/contracts";
import type {Sql} from "@dsh-agent/database";
import {check} from "./network.js";

const table="run_control.teaching_materials";
const own="tenant_id=$1 AND owner_uid=$2 AND merged_into IS NULL";
const pageSize=30;
type Review=Extract<TeachingCommand,{action:"reviewMaterials"|"completeMaterial"}>;
type RecordRow={id:string;revision:number;entry:MaterialInput;status:string;reason:string|null};

export function newEvidence(s:TeachingState,items:MaterialInput[]){
  const unique=new Map<string,TeachingState["evidence"][number]>();
  for(const {kind,...input} of items){
    const e=TeachingEvidence.parse(input);
    check(same(s.scope,e.scope),"请切换到对应教材单元再核验");
    if(!s.evidence.some(({id,verifiedAt,...saved})=>same(saved,e))){
      unique.set(JSON.stringify(e),{...e,id:randomUUID(),verifiedAt:new Date().toISOString()});
    }
  }
  return [...unique.values()];
}

// The personal inventory spans projects. Evidence is always copied into a single bound unit.
export class MaterialShelf {
  private owner:string[];
  constructor(private tx:Sql,args:string[],private s:TeachingState){this.owner=args.slice(0,2);}
  async audit(){
    const entries=this.s.evidence.map(({id,verifiedAt,...e})=>e);
    const result=await this.tx.query("SELECT (SELECT count(*)::int FROM "+table+
      " WHERE tenant_id=$1 AND owner_uid=$2 AND merged_into IS NOT NULL) AS merged,"+
      "(SELECT count(*)::int FROM jsonb_array_elements($3::jsonb) e WHERE NOT EXISTS "+
      "(SELECT 1 FROM "+table+" m WHERE "+own+" AND status='verified' AND (m.entry-'kind')=e.value)) AS missing",
      [...this.owner,JSON.stringify(entries)]);
    return {evidence:entries.length,missing:Number(result.rows[0]!.missing),merged:Number(result.rows[0]!.merged)};
  }
  async backfill(){
    check(this.s.scope && this.s.evidence.every(e=>same(e.scope,this.s.scope)),"请先检查历史教材范围");
    await this.lock();
    const all=this.s.evidence.map(({id,verifiedAt,...e})=>e);
    const absent=await this.tx.query("SELECT e.value AS entry FROM jsonb_array_elements($3::jsonb) e WHERE NOT EXISTS "+
      "(SELECT 1 FROM "+table+" m WHERE "+own+" AND status='verified' AND (m.entry-'kind')=e.value)",
      [...this.owner,JSON.stringify(all)]);
    const missing=absent.rows.length;
    if(missing){
      const entries=absent.rows.map(row=>({kind:"textbook" as const,...TeachingEvidence.parse(row.entry)}));
      for(let i=0;i<entries.length;i+=500)await this.ingest(entries.slice(i,i+500),true);
      if((await this.audit()).missing)throw Error("Historical evidence migration incomplete");
    }
    return {missing,migrated:missing};
  }
  async list(q:ShelfQuery){
    const groups=await this.tx.query("SELECT entry->'scope' AS scope,entry->>'kind' AS kind,status,count(*)::int AS count FROM "+table+
      " WHERE "+own+" GROUP BY 1,2,3",this.owner);
    const params:unknown[]=[...this.owner];
    const filters=[own];
    function add(column:string,value:string|undefined){
      if(value)filters.push(column+"=$"+params.push(value));
    }
    add("entry->'scope'->>'subject'",q.subject);
    add("entry->>'kind'",q.kind);
    add("status",q.status);
    if(q.unassigned)filters.push("entry->'scope' IS NULL");
    if(q.query)filters.push("strpos(lower((entry-'quote')::text),lower($"+params.push(q.query)+"))>0");
    const from=" FROM "+table+" WHERE "+filters.join(" AND ");
    const total=(await this.tx.query("SELECT count(*)::int AS total"+from,params)).rows[0]!.total;
    const rows=(await this.tx.query("SELECT id,entry,status,revision,reason"+from+
      " ORDER BY updated_at DESC,id LIMIT "+pageSize+" OFFSET $"+(params.length+1),[...params,(q.page-1)*pageSize])).rows;
    return TeachingShelf.parse({page:q.page,pageSize,total,groups:groups.rows.map(g=>({...g,scope:g.scope??undefined})),
      items:rows.map(r=>({...r,reason:r.reason??undefined}))});
  }
  private async lock(){
    await this.tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["teaching-materials:"+JSON.stringify(this.owner)]);
  }
  async ingest(entries:MaterialInput[],verified=false){
    await this.lock();
    const unique=new Map<string,object>();
    for(const entry of entries){
      const key=(verified?"verified:":"")+createHash("sha256").update(JSON.stringify(entry)).digest("hex");
      unique.set(key,{id:randomUUID(),key,entry,status:verified?"verified":entry.quote?"pending":"indexed"});
    }
    const rows=await this.tx.query("INSERT INTO "+table+" AS m(tenant_id,owner_uid,id,ingest_key,entry,status) "+
      "SELECT $1,$2,(item->>'id')::uuid,item->>'key',item->'entry',item->>'status' FROM jsonb_array_elements($3::jsonb) item ORDER BY item->>'key' "+
      "ON CONFLICT DO NOTHING RETURNING id",[...this.owner,JSON.stringify([...unique.values()])]);
    if(verified){
      await this.tx.query("UPDATE "+table+" SET status='verified',revision=revision+1,reason=NULL,updated_at=now() WHERE "+own+
        " AND status<>'verified' AND entry IN (SELECT value FROM jsonb_array_elements($3::jsonb))",[...this.owner,JSON.stringify(entries)]);
    }
    if(!verified)check(rows.rows.length,"本批资料已全部登记");
    return {imported:rows.rows.length,duplicates:entries.length-rows.rows.length};
  }
  async review(op:Review){
    await this.lock();
    const complete=op.action==="completeMaterial";
    const refs=complete?[{id:op.id,revision:op.expected}]:op.items;
    const result=await this.tx.query<RecordRow>("SELECT id,revision,entry,status,reason FROM "+table+
      " WHERE "+own+" AND id=ANY($3::uuid[]) ORDER BY id FOR UPDATE",[...this.owner,refs.map(r=>r.id)]);
    const rows=result.rows;
    check(rows.length===refs.length && rows.every(r=>refs.some(i=>i.id===r.id && i.revision===r.revision)),
      "资料重复、已变化或不可访问，请刷新后重试");
    const s=this.s;
    const evidence:MaterialInput[]=[];
    for(const r of rows){
      const e=r.entry;
      if(complete){
        check(r.status!=="verified","已核验资料不可覆盖，请登记新版本");
        e.page=op.page;e.quote=op.quote;r.status="pending";r.reason=null;
        continue;
      }
      switch(op.decision){
        case "assign":
          check(!e.scope && s.scope && r.status!=="rejected","仅可把未归属的可用资料分配至当前单元");
          e.scope=s.scope;break;
        case "verify":
          check(r.status==="pending"||r.status==="verified","请先补全资料或重新打开退回项");
          check(!!s.scope && same(e.scope,s.scope),"资料与本项目教材范围不一致");
          evidence.push(e);r.status="verified";break;
        case "reject":
          check(op.reason && (r.status==="pending"||r.status==="indexed"),"仅可退回待处理项并须填写原因");
          r.status="rejected";r.reason=op.reason;break;
        case "reopen":
          check(r.status==="rejected","仅可重新打开退回项");
          r.status=e.quote?"pending":"indexed";r.reason=null;break;
      }
    }
    const accepted=newEvidence(s,evidence);
    const duplicates=await this.tx.query("WITH pending AS (SELECT value->'entry' AS item FROM jsonb_array_elements($3::jsonb)) "+
      "SELECT 1 FROM pending GROUP BY item HAVING count(*)>1 UNION ALL SELECT 1 FROM "+table+" WHERE "+own+
      " AND NOT(id=ANY($4::uuid[])) AND entry IN (SELECT item FROM pending) LIMIT 1",
      [...this.owner,JSON.stringify(rows),refs.map(i=>i.id)]);
    check(!duplicates.rows.length,"更正或归属后与已有资料重复，请直接使用原记录");
    const updated=await this.tx.query("UPDATE "+table+" AS m SET entry=v.entry,status=v.status,reason=v.reason,revision=m.revision+1,updated_at=now() "+
      "FROM jsonb_to_recordset($3::jsonb) AS v(id uuid,entry jsonb,status text,reason text) "+
      "WHERE m.tenant_id=$1 AND m.owner_uid=$2 AND m.id=v.id AND (m.entry<>v.entry OR m.status<>v.status) RETURNING m.id",
      [...this.owner,JSON.stringify(rows)]);
    check(updated.rows.length || accepted.length,"该资料已在本项目核验");
    s.evidence.push(...accepted);
    return {materials:refs,decision:complete?"complete":op.decision,reason:complete?undefined:op.reason,accepted};
  }
}
