import { z } from "zod";

export const ObjectKey = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/)
  .refine(k => !Object.hasOwn(Object.prototype,k) && k!=="prototype");
const label = z.string().trim().min(1).max(80).refine(t=>!t.includes("\0"));
const keys = z.array(ObjectKey).max(24).refine(ids=>new Set(ids).size===ids.length);
const field = z.object({key:ObjectKey,label,type:z.enum(["text","number","boolean"]),required:z.boolean()}).strict();
const artifact = z.object({
  id:ObjectKey, label, skillId:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(), scope:z.enum(["unit","lesson","variant"]), parents:keys,
  coverage:z.enum(["all","partial","warn","off"]), duration:z.boolean(), answers:z.boolean(),
  activityFrom:ObjectKey.optional(), allowDraftInput:z.boolean(), review:z.boolean(),
  fields:z.array(field).max(16).refine(fs=>new Set(fs.map(f=>f.key)).size===fs.length)
}).strict();
type Artifact = z.infer<typeof artifact>;

export function dependencyOrder(objects:Artifact[]) {
  const pending=new Set(objects);
  const order=new Set<string>();
  while(pending.size) {
    const count=pending.size;
    for(const item of pending) if(item.parents.every(id=>order.has(id))) {
      order.add(item.id);
      pending.delete(item);
    }
    if(count===pending.size) return undefined;
  }
  return [...order];
}
export const ApplicationPolicy=z.object({
  schemaVersion:z.literal(1), defaultMinutes:z.number().int().min(1).max(480),
  evidenceLimit:z.number().int().min(1).max(50), historyLimit:z.number().int().min(1).max(100),
  objects:z.array(artifact).min(2).max(24)
}).strict().superRefine(({objects},ctx)=>{
  const byId=new Map(objects.map(o=>[o.id,o]));
  const rank={unit:0,lesson:1,variant:2};
  const problem=(message:string)=>ctx.addIssue({code:"custom",message,path:["objects"]});
  if(byId.size!==objects.length || !dependencyOrder(objects)) problem("产物标识重复、依赖缺失或出现循环");
  const unit=byId.get("unit"),lesson=byId.get("lesson");
  if(unit?.scope!=="unit" || unit.parents.length || unit.allowDraftInput ||
     lesson?.scope!=="lesson" || lesson.parents.join()!=="unit" || lesson.allowDraftInput)
    problem("单元、课时必须保留已确认的基础契约");
  for(const o of objects) {
    if(o.id!=="unit" && !o.parents.length || o.parents.some(id=>rank[byId.get(id)?.scope??"variant"]>rank[o.scope]) ||
       o.scope==="variant" && !o.parents.includes("lesson")) problem("产物依赖超出作用范围");
    if(o.activityFrom && !o.parents.includes(o.activityFrom)) problem("活动来源必须是直接上游");
  }
});
export type ApplicationPolicy=z.infer<typeof ApplicationPolicy>;
export const StepAccess=z.object({
  directory:z.boolean().optional(),readEvidence:z.boolean().optional(),proposePoints:z.boolean().optional(),
  pauseAfterDraft:z.boolean().optional(),
  label, writes:keys, memory:z.boolean().optional(), classroom:z.boolean(), content:z.boolean(), knowledge:z.boolean(),
  skillIds:z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).max(30)
    .refine(ids=>new Set(ids).size===ids.length).optional()
}).strict();
export type StepAccess=z.infer<typeof StepAccess>;
export function canSearchTeaching(step:{id:string;access?:StepAccess}) {
  return step.access?.knowledge ?? step.id==="evidence";
}
export const ApplicationRef=z.object({id:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),version:z.number().int().positive()}).strict();
export const ApplicationBinding=z.object({definition:ApplicationRef,policy:ApplicationPolicy}).strict();
export type ApplicationBinding=z.infer<typeof ApplicationBinding>;

// Unversioned projects retain the original contracts even after new templates are published.
const baseline={coverage:"all",duration:false,answers:false,allowDraftInput:false,review:false,fields:[]} as const;
export const legacyPolicy=ApplicationPolicy.parse({
  schemaVersion:1,defaultMinutes:45,evidenceLimit:12,historyLimit:30,
  objects:[
    {...baseline,id:"unit",label:"单元契约",scope:"unit",parents:[],coverage:"off"},
    {...baseline,id:"lesson",label:"课时契约",scope:"lesson",parents:["unit"],coverage:"partial"},
    {...baseline,id:"plan",label:"教案",scope:"variant",parents:["lesson"],duration:true,allowDraftInput:true},
    {...baseline,id:"exercise",label:"练习",scope:"variant",parents:["lesson","plan"],answers:true,allowDraftInput:true},
    {...baseline,id:"report",label:"质量报告",scope:"variant",parents:["lesson","plan","exercise"]},
    {...baseline,id:"deck",label:"课件页结构",scope:"variant",parents:["lesson","plan"],activityFrom:"plan"},
    {...baseline,id:"assessment",label:"单元评价",scope:"unit",parents:["unit"]}
  ]
});
export function legacyAccess(id:string):StepAccess {
  const roles=new Map([
    ["router",["任务路由"]],["evidence",["资料依据"]],["planner",["单元规划","unit","lesson","assessment"]],
    ["designer",["课时设计","plan","deck"]],["reviewer",["评价审校","exercise","report"]]
  ]);
  const [label,...writes]=roles.get(id)??["只读"];
  return {label:label!,writes,classroom:id==="designer" || id==="reviewer",content:!!writes.length,knowledge:id==="evidence"};
}
