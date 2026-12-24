import {randomUUID} from "node:crypto";
import {isDeepStrictEqual as same} from "node:util";
import { legacyAccess, type ApplicationBinding, type AgentDefinition, type StepAccess, TeachingState, TeachingResult, TeachingView, TeachingVersion, type Principal, type TeachingCommand,
  type TeachingOperation, type TeachingTask, type ShelfQuery, type TeachingDraft } from "@dsh-agent/contracts";
import { cachedRead, ProjectLedger, type Database, type Sql } from "@dsh-agent/database";
import {traceImpact,Blocked,check,coverage,decide,find,impacts,materials,objectId,patchParts,selectParts,policyOf,propose,ref,visible,type Origin} from "./network.js";

import {normalize,sensitive} from "@dsh-agent/memory/store";
import {TeacherResources,template} from "./resources.js";
import {derive,exerciseChange} from "./parallel.js";

import {MaterialShelf} from "./shelf.js";
import {addPoints,approvedPoints,correctPoint,feedback,blockers,countDecision,decisions,gaps,reviewPoints} from "./quality.js";

import {readProject,header,rows,type Counts} from "./persistence.js";
import {claimApproval,decideApproval,pause,pending} from "./approvals.js";

type Actor=Pick<Principal,"tenantId"|"uid">;
const where="tenant_id=$1 AND owner_uid=$2 AND workspace_id=$3";
const empty={nodes:[],tasks:[],classes:[],evidence:[]};
function matches(s:TeachingState,d?:AgentDefinition) {
  const pin=s.application?.definition;
  return pin ? !!d?.application && d.id===pin.id && d.version===pin.version : !d?.application;
}
function taskOf(s:TeachingState,id?:string) {
  const task=s.tasks.find(t=>t.id===id);
  check(task && !task.closed,"请从青禾备课工作台选择有效任务并开启新会话");
  return task;
}
function checkOverrides(overrides:NonNullable<TeachingTask["overrides"]>){
  check(new Set(overrides.map(o=>normalize(o.key))).size===overrides.length,"临时条件名称重复");
  check(overrides.every(o=>!sensitive(o.key+" "+o.value)),"请勿填写敏感凭证");
}
function rights(access:StepAccess){
  const directory=access.directory??(access.knowledge||access.content);
  const read=directory && (access.readEvidence??(access.knowledge||access.content));
  return {directory,read,suggest:read && (access.proposePoints??access.knowledge)};
}
type SkillInfo={id:string;name?:string;version:number};
function context(s:TeachingState,task:TeachingTask,access:StepAccess,skills:SkillInfo[]) {
  const classroom=access.classroom ? s.classes.find(c=>c.id===task.classroomId) : undefined;
  const nodes=visible(s,task);
  const parent=find(s,"unit")?.current;
  const {overrides,asset,standard,sharedExercise,term,classroomId,...basic}=task;
  const visibleTask={...basic,...(access.classroom?{classroomId,term,standard,sharedExercise}:{})};
  return {scope:s.scope,task:visibleTask,classroom,role:access.label,permittedDrafts:access.writes,
    objects:policyOf(s).objects.filter(o=>access.writes.includes(o.id)).map(o=>{
      const skill=skills.find(a=>a.id===o.skillId && (!access.skillIds || access.skillIds.includes(a.id)));
      return skill?{...o,recommendedSkill:{name:skill.name??skill.id,version:skill.version}}:o;
    }),
    outline:parent?.lessons, nodes:nodes.map(n=>!access.content ?
      {id:n.id,version:n.current?.version,draft:n.draft?.version,stale:n.stale}:n),
    sources:(rights(access).directory?materials(s,task):[]).map(({id,documentId,version,page,lesson})=>({id,documentId,version,page,lesson}))};
}
function report(s:TeachingState,task:TeachingTask) {
  const nodes=visible(s,task);
  const unit=find(s,"unit")?.current;
  const questionKinds=new Set(policyOf(s).objects.filter(o=>o.answers && o.scope==="variant" && o.parents[0]==="lesson").map(o=>o.id));
  // Only report mappings across classes, never text, task constraints or profile data.
  const unitCoverage=unit?.parts.map(goal=>({
    goal:goal.id,lessons:unit.lessons!.flatMap((title,i)=>{
      const lesson=i+1;
      if(task.lesson && task.lesson!==lesson) return [];
      const contract=find(s,"lesson:"+lesson);
      const anchors=contract?.current?.parts.filter(p=>p.goals.includes(goal.id)).map(p=>p.id) ?? [];
      const exercises=(task.lesson?nodes:s.nodes).filter(n=>{
        const [kind,number]=n.id.split(":");
        return questionKinds.has(kind!) && number===String(lesson);
      }).map(n=>{
        const v=(n.draft ?? n.current)!;
        return {...ref(v),published:!n.draft,stale:!!n.stale.length,questions:v.parts.filter(p=>p.goals.some(id=>anchors.includes(id))).map(p=>p.id)};
      });
      return [{lesson,title,confirmed:!!contract?.current,stale:!!contract?.stale.length,anchors,exercises}];
    })
  }));
  const local=nodes.map(n=>{
    const v=n.draft ?? n.current!;
    const upstream=v.inputs[0] && nodes.find(a=>a.id===v.inputs[0]!.id);
    const parent=upstream && [upstream.draft,upstream.current].find(p=>p?.version===v.inputs[0]!.version);
    return {id:v.id,issues:v.issues,stale:n.stale,coverage:parent?coverage(parent,v):[]};
  });
  return {unitCoverage,local};
}


export class TeachingStore {
  private constructor(private tx:Sql,private ledger:ProjectLedger,private s:TeachingState,private legacy:boolean,private counts?:Counts){}
  static async listMaterials(tx:Sql,actor:Actor,workspaceId:string,query:ShelfQuery){
    const args=await ProjectLedger.scope(tx,actor,workspaceId,"teaching");
    return new MaterialShelf(tx,args,{...empty,revision:0}).list(query);
  }
  static async read(db:Database,actor:Actor,workspaceId:string){
    const scope=[actor.tenantId,actor.uid,workspaceId.toLowerCase(),"teaching"];
    const core=await cachedRead(db,["run_control.object_projects"],["teaching.v3",...scope],
      ()=>db.transaction(async tx=>(await TeachingStore.bind(tx,actor,workspaceId,false)).core()),scope);
    // Opt-in, expiring preferences and cross-project assets are never cached in this project snapshot.
    return db.transaction(async tx=>{
      const args=await ProjectLedger.scope(tx,actor,workspaceId,"teaching");
      return TeachingView.parse({...core,resources:await new TeacherResources(tx,args,core.state).view()});
    });
  }
  static async bind(tx:Sql,actor:Actor,workspaceId:string,write:boolean) {
    const ledger=await ProjectLedger.open(tx,actor,workspaceId,"teaching",write);
    if(ledger.revision) {
      const {state,counts}=readProject(ledger);
      return new TeachingStore(tx,ledger,state,false,counts);
    }
    // Read-only visits never migrate data. The first writer owns the new project head
    // and copies historic versions under the original row policies in the same transaction.
    const args=ledger.args.slice(0,3);
    await tx.query("SELECT set_config('qinghe.tenant',$1,true),set_config('qinghe.uid',$2,true),set_config('qinghe.workspace',$3,true)",args);
    const [old]=(await tx.query("SELECT revision,data FROM run_control.qinghe_designs WHERE "+where+(write?" FOR UPDATE":" FOR SHARE"),args)).rows;
    const state=TeachingState.parse({...empty,...old?.data as object,revision:old?.revision??0});
    if(write && state.revision){
      const counts=await decisions(tx,ledger.args,state,true);
      await ledger.initialize(rows(state),header(state,counts),state.revision);
      const copied=await tx.query("INSERT INTO run_control.object_history(tenant_id,owner_uid,workspace_id,space,revision,action,id,summary,snapshot,created_at) "+
        "SELECT tenant_id,owner_uid,workspace_id,$4,revision,action,change->'version'->>'id',COALESCE(change->'version'->>'title',''),change,created_at "+
        "FROM run_control.qinghe_versions WHERE "+where+" AND revision<=$5 RETURNING revision",[...ledger.args,state.revision]);
      if(copied.rows.length!==state.revision)throw Error("Incomplete teaching history");
    }
    return new TeachingStore(tx,ledger,state,!write && !!old);
  }
  private async commit(action:string,change:object) {
    const state=TeachingState.parse(this.s);
    const version=(change as {version?:TeachingVersion}).version;
    this.counts??=await decisions(this.tx,this.ledger.args,state,this.legacy);
    countDecision(this.counts,action,version);
    this.s.revision=await this.ledger.save(rows(state),header(state,this.counts),{action,id:version?.id,summary:version?.title??"",snapshot:change});
  }
  async version(revision:number) {
    const change=this.legacy?(await this.tx.query("SELECT change FROM run_control.qinghe_versions WHERE "+where+
      " AND revision=$4",[...this.ledger.args.slice(0,3),revision])).rows[0]?.change:await this.ledger.snapshot(revision);
    const version=(change as {version?:unknown}|undefined)?.version;
    return version?TeachingVersion.parse(version):null;
  }
  searchScope(taskId:string|undefined,definition?:AgentDefinition) {
    if(!matches(this.s,definition)) return undefined;
    const task=this.s.tasks.find(t=>t.id===taskId && !t.closed);
    if(!task || !this.s.scope) return undefined;
    return {...this.s.scope,...(task.lesson ? {lesson:task.lesson} : {})};
  }
  get shelf(){return new MaterialShelf(this.tx,this.ledger.args,this.s);}
  private get resources(){return new TeacherResources(this.tx,this.ledger.args,this.s);}
  asset(id:string,version:number){return this.resources.asset({id,version});}
  async storage(){
    return {format:this.legacy?"legacy":this.counts||!this.s.revision?"rows":"embedded",...await this.shelf.audit()};
  }
  private async core() {
    const limit=policyOf(this.s).historyLimit;
    const history=this.legacy?(await this.tx.query("SELECT revision,action,created_at,change->'version'->>'title' AS title FROM run_control.qinghe_versions WHERE "+where+
      " AND revision<=$4 ORDER BY revision DESC LIMIT $5",[...this.ledger.args.slice(0,3),this.s.revision,limit])).rows.map(r=>({
        action:r.action,revision:r.revision,at:new Date(String(r.created_at)).toISOString(),title:r.title??undefined
      })):(await this.ledger.history(limit)).map(({revision,action,at,summary})=>({revision,action,at,title:summary||undefined}));
    const counts=this.counts??await decisions(this.tx,this.ledger.args,this.s,this.legacy);
    return {state:this.s,quality:{...counts,gaps:gaps(this.s)},impacts:impacts(this.s),history};
  }
  async view(warning?:string){
    return TeachingView.parse({...await this.core(),warning,resources:await this.resources.view()});
  }
  async begin(taskId:string,definition:AgentDefinition,runId:string){
    check(matches(this.s,definition),"工作流与绑定版本不一致");
    const task=taskOf(this.s,taskId);
    const result=claimApproval(this.s,task,definition,runId);
    if(result)await this.commit("resume",{approvalId:result.id,runId});
    return result;
  }
  async end(runId:string,success:boolean){
    const a=this.s.approvals?.find(item=>item.state==="running" && item.continuationRun===runId);
    if(!a)return;
    a.state=success?"completed":"interrupted";a.updatedAt=new Date().toISOString();
    await this.commit(success?"resumed":"interrupted",{approvalId:a.id,runId});
  }
  async manage(op:TeachingCommand,binding?:ApplicationBinding) {
    const s=this.s;
    if(op.revision!==s.revision) return this.view("内容已变化，请核对新版本再操作");
    let change:object={};
    try {
      const requested="definition" in op ? op.definition : undefined;
      check(same(requested,binding?.definition) && (!binding || !s.scope),"项目已绑定版本或缺少有效的应用定义");
      switch(op.action) {
        case "scope": {
          check(!s.scope,"项目已经绑定教材范围");
          s.scope=op.scope;
          change={scope:op.scope};
          break;
        }
        case "verify": {
          check(!s.scope || same(op.scope,s.scope),"一个项目仅允许一个教材单元，切换请另建项目");
          check(op.evidence.every(e=>same(e.scope,op.scope)),"教材范围冲突，请核对版次、年级、册次和单元");
          const accepted=op.evidence.filter((e,i)=>!s.evidence.some(({id,verifiedAt,...other})=>same(e,other)) &&
            op.evidence.findIndex(v=>same(v,e))===i).map(e=>({...e,id:randomUUID(),verifiedAt:new Date().toISOString()}));
          check(accepted.length,"该资料已核验");
          await this.shelf.ingest(accepted.map(({id,verifiedAt,...e})=>({kind:"textbook",...e})),true);
          s.scope=op.scope;s.evidence.push(...accepted);change={accepted};break;
        }
        case "migrateEvidence":
          change=await this.shelf.backfill();break;
        case "approval": {
          const a=s.approvals?.find(t=>t.id===op.id);
          if(a?.state==="running" && (op.decision==="retry"||op.decision==="cancel")){
            const row=(await this.tx.query("SELECT state FROM run_control.runs WHERE id=$1 AND tenant_id=$2 AND owner_uid=$3",
              [a.continuationRun,...this.ledger.args.slice(0,2)])).rows[0];
            check(row && ["failed","canceled"].includes(String(row.state)),"续办仍在执行或无法确认已停止");
            a.state="interrupted";
          }
          change=decideApproval(s,op);break;
        }
        case "importMaterials":
          change=await this.shelf.ingest(op.entries);break;
        case "completeMaterial":case "reviewMaterials":
          change=await this.shelf.review(op);break;
        case "correctPoint":case "reviewPoints": {
          const ids=op.action==="correctPoint"?[op.id]:op.ids;
          check(!s.approvals?.some(a=>["ready","running","interrupted"].includes(a.state) &&
            a.pointIds?.some(id=>ids.includes(id))),"本批知识点已审批，请先完成或取消续办");
          change=op.action==="correctPoint"?correctPoint(s,op):reviewPoints(s,op);break;
        }
        case "points":
          change=addPoints(s,op.points);break;
        case "feedback":case "resolveFeedback":
          change=feedback(s,op);break;
        case "preference": case "forgetPreference":
          change=await this.resources.preference(op);break;
        case "saveAsset": case "assetState":
          change=await this.resources.save(op);break;
        case "reuseAsset": {
          const task=taskOf(s,op.taskId),asset=await this.resources.active(op.asset);
          check(!find(s,objectId(s,asset.content.kind,task)),"目标已有内容，请在新任务中将资产作为参考");
          const version=propose(s,task,{...asset.content,citations:op.citations,memories:[]},[]);
          version.adoptedAsset=op.asset;
          change={version};break;
        }
        case "derive": {
          for(const {task,node,version} of derive(s,op)){
            s.tasks.push(task);
            s.nodes.push(node);
            await this.commit("derive",{taskId:task.id,version});
          }
          return this.view();
        }
        case "refreshExercise": case "forkExercise":
          change=exerciseChange(s,taskOf(s,op.taskId),op);break;
        case "updateClass": {
          const c=s.classes.find(c=>c.id===op.id);
          check(c,"班级不存在");
          Object.assign(c,{name:op.name,term:op.term,profile:op.profile});
          change={classroomId:c.id};break;
        }
        case "class": {
          const c={id:randomUUID(),name:op.name,term:op.term,profile:op.profile};
          s.classes.push(c); change=c;break;
        }
        case "taskConditions": {
          const task=taskOf(s,op.taskId);
          checkOverrides(op.overrides);
          task.overrides=op.overrides;
          change={taskId:task.id};break;
        }
        case "task": {
          check(s.scope,"请先核验教材");
          const unit=find(s,"unit")?.current;
          check(!op.lesson || unit && op.lesson<=unit.lessons!.length,"请先发布单元并选择有效课时");
          check(!op.classroomId || op.lesson && s.classes.some(c=>c.id===op.classroomId),"班级不属于当前项目或未选择课时");
          checkOverrides(op.overrides??[]);
          check(!op.classroomId || !op.term || s.classes.some(c=>c.id===op.classroomId && c.term===op.term),"学期与班级不符");
          if(op.asset)await this.resources.active(op.asset);
          const {revision,action,...input}=op;
          const task={...input,id:randomUUID(),closed:false};
          s.tasks.push(task);change=task;break;
        }
        case "close": {
          const task=taskOf(s,op.taskId);
          check(!pending(s,task.id),"请先完成或取消审批");
          task.closed=true;change={taskId:task.id};break;
        }
        case "draft": {
          const task=taskOf(s,op.taskId);
          const node=find(s,objectId(s,op.draft.kind,task));
          const prior=node?.draft;
          check(!prior || prior.taskId===task.id,"请先处理其他任务的草稿");
          check(!op.draft.memories.length || same((prior??node?.current)?.memories,op.draft.memories),"不允许自行指定记忆版本");
          change={version:propose(s,task,op.draft,op.locked)};break;
        }
        case "selectParts": {
          const node=find(s,op.id);
          check(node?.draft && node.draft.version===op.version,"同步草稿已变化，请刷新");
          change={version:selectParts(s,taskOf(s,node.draft.taskId),node,op.parts)};
          break;
        }
        case "review": {
          const node=find(s,op.id);
          check(node?.draft && node.draft.version===op.version,"草稿已变化，请刷新");
          check(policyOf(s).objects.some(o=>o.id===node.draft!.kind && o.review),"此产物无需单独复核");
          check(!node.draft.issues.length && node.reviewedVersion!==op.version,"请修复覆盖问题或刷新复核状态");
          check(!blockers(s,node.draft).length,"请先处理相关版本的质量问题");
          node.reviewedVersion=op.version;
          change={id:op.id,reviewedVersion:op.version};break;
        }
        case "publish": case "reject":
          check(op.action==="reject" || !find(s,op.id)?.draft || !blockers(s,find(s,op.id)!.draft!).length,
            "请先处理当前版本的质量问题");
          change={version:decide(s,op.id,op.version,op.action==="publish")};break;
      }
    } catch(err) {
      if(err instanceof Blocked) return this.view(err.message);
      throw err;
    }
    if(binding) {
      s.application=binding;
      change={...change,definition:binding.definition};
    }
    await this.commit(op.action,change);
    return this.view();
  }
  async invoke(taskId:string|undefined,role:string,origin:Origin,op:TeachingOperation,
      authorizeMemories:(usage:TeachingDraft["memories"])=>Promise<boolean>,definition?:AgentDefinition,library:SkillInfo[]=[]):Promise<TeachingResult> {
    const s=this.s;
    try {
      check(matches(s,definition),"工作流与项目绑定的应用版本不一致");
      const access=s.application ? definition?.workflow?.steps.find(step=>step.id===role)?.access : legacyAccess(role);
      check(access,"当前步骤未配置权限");
      const task=taskOf(s,taskId);
      const gate=pending(s,task.id);
      let pauseId:string|undefined;
      if(op.action==="suggestPoints" && rights(access).suggest && op.points && op.revision!==undefined && op.revision<s.revision){
        const snapshot=await this.ledger.snapshot(op.revision+1,"suggestPoints") as
          {receipt?:unknown;reply?:TeachingResult}|undefined;
        if(snapshot?.reply && same(snapshot.receipt,{...origin,role,taskId:task.id,points:op.points}))
          return TeachingResult.parse(snapshot.reply);
        return {status:"conflict",revision:s.revision,reason:"请重新读取上下文"};
      }
      if(gate && ["suggestPoints","draft","sync"].includes(op.action))
        check(gate.state==="running" && gate.continuationRun===origin.runId,"当前任务等待审批或续办");
      let data:unknown;
      switch(op.action) {
        case "context": {
          const {conditions,template:asset}=await this.resources.inputs(task,access,definition?.memory);
          const shared=access.content && access.classroom && task.sharedExercise;
          const node=shared?find(s,shared.id):undefined;
          const pinned=shared && node && !node.stale.length ? (node.current?.version===shared.version ? node.current : await this.version(shared.version)):null;
          data={...context(s,task,access,[...definition?.skills??[],...library]),conditions,template:asset,
            knowledgePoints:rights(access).read ? approvedPoints(s,task):undefined,
            sharedExercise:shared?{needsUpdate:!pinned || node?.current?.version!==shared.version,
              content:pinned && pinned.id===shared.id ? template(pinned):undefined}:undefined};
          break;
        }
        case "suggestPoints": {
          check(rights(access).suggest && op.points,"仅资料步骤可以提出知识点候选");
          if(op.revision!==s.revision)return {status:"conflict",revision:s.revision,reason:"请重新读取上下文"};
          const returned=gate?.decision==="return" && gate.stepId===role ? gate.pointIds : undefined;
          const change=addPoints(s,op.points,task,origin,returned);
          pauseId=pause(s,task,origin,role,definition,change);
          const reply=TeachingResult.parse({status:"ok",revision:s.revision+1,pause:pauseId,data:{pending:change.points.length}});
          await this.commit("suggestPoints",{...change,receipt:{...origin,role,taskId:task.id,points:op.points},reply});
          return reply;
        }
        case "coverage": data=report(s,task);break;
        case "search": {
          check(rights(access).read,"当前角色无权读取核验资料原文");
          const query=(op.query ?? "").normalize("NFKC").toLowerCase();
          data=materials(s,task).filter(e=>[e.id,e.documentId,e.page,e.quote].some(value=>value.normalize("NFKC").toLowerCase().includes(query))).slice(0,policyOf(s).evidenceLimit);
          break;
        }
        case "impact":
          data=visible(s,task).map(n=>({id:n.id,affected:traceImpact(s,n).filter(a=>
            !task.lesson || visible(s,task).some(local=>local.id===a.id))}));break;
        case "sync": {
          const patch=op.patch;
          check(patch,"请提供要同步的对象版本和完整片段");
          const node=visible(s,task).find(n=>n.id===patch.id);
          check(node?.current && node.current.version===patch.version && access.writes.includes(node.current.kind),"当前对象版本或角色无效");
          if(node.draft?.runId===origin.runId && node.draft.sync && op.revision===node.draft.version-1 &&
            patch.parts.every(p=>same(node.draft!.parts.find(a=>a.id===p.id),p)) &&
            node.draft.sync.changed.every(id=>patch.parts.some(p=>p.id===id))){
            return TeachingResult.parse({status:"ok",revision:s.revision,data:ref(node.draft)});
          }
          if(op.revision!==s.revision)return {status:"conflict",revision:s.revision,reason:"数据已更新，请重新读取上下文"};
          check(!node.current.memories.length || await authorizeMemories(node.current.memories),"个人记忆未授权或版本已失效");
          const inputs=await this.resources.inputs(task,access,definition?.memory);
          const version=patchParts(s,task,node,patch.parts,origin);
          if(inputs.profileInputs.length)version.profileInputs=inputs.profileInputs;
          if(inputs.template)version.adoptedAsset=task.asset;
          pauseId=pause(s,task,origin,role,definition,{version});
          await this.commit("sync",{version,approvalId:pauseId});
          data={...ref(version),sync:version.sync,issues:version.issues};
          break;
        }
        case "draft": {
          const draft=op.draft;
          check(draft && access.writes.includes(draft.kind),"当前步骤无此产物的起草权限");
          check(draft.kind!=="exercise" || !task.sharedExercise,"本任务使用共用练习，须由教师先拆分");
          const node=find(s,objectId(s,draft.kind,task));
          check(!node?.stale.length,"待同步产物请使用 sync 提交局部修改，不可重写整份文档");
          const previous=node?.draft;
          if(previous && previous.runId===origin.runId && same(draft,extractDraft(previous))) {
            return TeachingResult.parse({status:"ok",revision:s.revision,data:ref(previous)});
          }
          if(op.revision!==s.revision) return {status:"conflict",revision:s.revision,reason:"数据已更新，重新读取上下文后再提议"};
          check(!draft.memories.length || await authorizeMemories(draft.memories),"个人记忆未授权或版本已失效");
          const inputs=await this.resources.inputs(task,access,definition?.memory);
          const version=propose(s,task,draft,[],origin);
          if(inputs.profileInputs.length)version.profileInputs=inputs.profileInputs;
          if(inputs.template)version.adoptedAsset=task.asset;
          pauseId=pause(s,task,origin,role,definition,{version});
          await this.commit("propose",{version,approvalId:pauseId});
          data={...ref(version),issues:version.issues,warnings:version.warnings,affected:traceImpact(s,find(s,version.id)!)};
          break;
        }
      }
      return TeachingResult.parse({status:"ok",revision:s.revision,pause:pauseId,data:JSON.parse(JSON.stringify(data))});
    } catch(err) {
      if(err instanceof Blocked) return {status:"blocked",revision:s.revision,reason:err.message};
      throw err;
    }
  }
}
function extractDraft({kind,values,title,body,parts,citations,lessons,memories}:TeachingVersion) {
  return {kind,...(values?{values}:{}),title,body,parts,citations,...(lessons ? {lessons}:{}),memories};
}
export {Blocked} from "./network.js";
