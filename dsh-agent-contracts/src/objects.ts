import { z } from "zod";
import { ApplicationRef, ObjectKey } from "./application.js";

const text=(max:number)=>z.string().trim().min(1).max(max).refine(v=>v.isWellFormed()&&!v.includes("\0"));
const label=text(80);
const uid=z.uuid().toLowerCase();
const revision=z.number().int().nonnegative();
const version=revision.positive();
const scalar=z.union([text(12000),z.number(),z.boolean()]);
const field=z.object({key:ObjectKey,label,type:z.enum(["text","number","boolean"]),required:z.boolean()}).strict();
const rule=z.object({
  field:ObjectKey, operator:z.enum(["min","max","equals","contains","present"]),
  expected:scalar.optional(), level:z.enum(["draft","publish","warn"]),message:text(200)
}).strict();
const objectType=z.object({
  id:ObjectKey,label,fields:z.array(field).max(32),rules:z.array(rule).max(32),
  approvals:z.array(label).max(8)
}).strict();
const relation=z.object({
  id:ObjectKey,label,from:ObjectKey,to:ObjectKey,minimum:revision.max(64),maximum:version.max(64),
  propagate:z.boolean()
}).strict();
const unique=(items:string[])=>new Set(items).size===items.length;
export const ObjectPolicy=z.object({
  schemaVersion:z.literal(1),objects:z.array(objectType).min(1).max(24),relations:z.array(relation).max(64)
}).strict().superRefine(({objects,relations},ctx)=>{
  const issue=(message:string)=>ctx.addIssue({code:"custom",message});
  const kinds=new Set(objects.map(o=>o.id));
  if(kinds.size!==objects.length || !unique(relations.map(r=>r.id))) issue("对象或关系标识重复");
  for(const o of objects){
    const fields=new Map(o.fields.map(f=>[f.key,f.type]));
    if(fields.size!==o.fields.length || !unique(o.approvals))issue("字段或审批环节重复");
    for(const r of o.rules){
      const type=fields.get(r.field);
      if(!type || (r.operator==="present"?r.expected!==undefined:typeof r.expected!==(type==="text"?"string":type)) ||
        (r.operator==="min"||r.operator==="max")&&type!=="number" ||
        r.operator==="contains"&&type!=="text")issue("规则与字段类型不匹配");
    }
  }
  for(const r of relations)if(!kinds.has(r.from)||!kinds.has(r.to)||r.maximum<r.minimum)
    issue("关系端点或数量无效");
  // Only mandatory edges require a type-level order. Optional edges are checked on actual instances.
  const ready=new Set<string>();
  for(let pass=0;pass<objects.length;pass++)for(const o of objects){
    const edges=relations.filter(r=>r.from===o.id&&r.minimum);
    if(edges.reduce((n,r)=>n+r.minimum,0)>64){issue("必需引用数量超过单个对象容量");return;}
    if(edges.every(r=>ready.has(r.to)))ready.add(o.id);
  }
  if(ready.size!==objects.length)issue("必需关系构成循环");
});
export type ObjectPolicy=z.infer<typeof ObjectPolicy>;
export const ObjectBinding=z.object({definition:ApplicationRef,policy:ObjectPolicy}).strict();
export type ObjectBinding=z.infer<typeof ObjectBinding>;
const link=z.object({relation:ObjectKey,target:uid,version,field:ObjectKey.optional()}).strict();
export const ObjectDraft=z.object({kind:ObjectKey,title:text(160),values:z.record(ObjectKey,scalar),links:z.array(link).max(64)}).strict();
export type ObjectDraft=z.infer<typeof ObjectDraft>;
export const ObjectVersion=ObjectDraft.extend({
  version,base:revision,at:z.iso.datetime(),warnings:z.array(z.string()),blocks:z.array(z.string()),
  taskId:uid.optional(),runId:uid.optional(),messageId:uid.optional()
}).strict();
export type ObjectVersion=z.infer<typeof ObjectVersion>;
export const ProjectObject=z.object({
  id:uid,current:ObjectVersion.optional(),draft:ObjectVersion.optional(),approved:z.array(label),stale:z.array(uid)
}).strict();
export type ProjectObject=z.infer<typeof ProjectObject>;
const status=z.enum(["pending","active","waiting","failed","completed","cancelled","expired"]);
export const ProjectTask=z.object({
  id:uid,title:text(200),details:text(2000).optional(),objectId:uid.optional(),status,
  priority:z.enum(["normal","high"]),due:z.iso.datetime().optional(),updatedAt:z.iso.datetime(),note:text(500).optional()
}).strict();
export type ProjectTask=z.infer<typeof ProjectTask>;
const proposal=z.object({action:z.literal("draft"),revision,id:uid.optional(),draft:ObjectDraft}).strict();
export const ObjectCommand=z.discriminatedUnion("action",[
  z.object({action:z.literal("bind"),revision,definition:ApplicationRef}).strict(),
  proposal,
  z.object({action:z.enum(["approve","reject","publish"]),revision,id:uid,version}).strict(),
  z.object({action:z.literal("task"),revision,...ProjectTask.pick({title:true,details:true,objectId:true,priority:true,due:true}).shape}).strict(),
  z.object({action:z.literal("transition"),revision,id:uid,status,note:text(500).optional()}).strict()
]);
export type ObjectCommand=z.infer<typeof ObjectCommand>;
export const ObjectChange=z.object({change:ObjectCommand,binding:ObjectBinding.optional()}).strict();
export const ObjectView=z.object({
  revision,binding:ObjectBinding.optional(),nodes:z.array(ProjectObject),tasks:z.array(ProjectTask),
  history:z.array(z.object({revision:version,action:z.string(),id:uid.optional(),at:z.string(),summary:z.string()})),
  warning:z.string().optional()
}).strict();
export type ObjectView=z.infer<typeof ObjectView>;
export const ObjectOperation=z.object({
  action:z.enum(["context","read","draft"]),id:uid.optional(),revision:revision.optional(),draft:ObjectDraft.optional()
}).strict();
export type ObjectOperation=z.infer<typeof ObjectOperation>;
export const ObjectResult=z.object({
  status:z.enum(["ok","blocked","conflict"]),revision,reason:z.string().optional(),data:z.json().optional()
}).strict();

// Downstream traversal shared by application-defined and teaching object graphs.
export function dependentIds<T extends {id:string}>(nodes:T[],root:string,parents:(node:T)=>string[]){
  const reverse=new Map<string,Set<string>>();
  for(const node of nodes)for(const id of parents(node)){
    const children=reverse.get(id)??new Set<string>();
    children.add(node.id);
    reverse.set(id,children);
  }
  const seen=new Set([root]);
  for(const id of seen)for(const child of reverse.get(id)??[])seen.add(child);
  seen.delete(root);
  return seen;
}
