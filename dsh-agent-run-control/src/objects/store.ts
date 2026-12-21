import {ProjectLedger} from "@dsh-agent/database";
import {isDeepStrictEqual} from "node:util";
import {ObjectView,ObjectResult,ObjectVersion,type ObjectCommand,type ObjectBinding,type Principal,
  type ObjectOperation,type AgentDefinition,type StepAccess} from "@dsh-agent/contracts";
import type {Sql} from "../database.js";
import {affected,changeObject,ensure,expire,ObjectConflict,type Mutation} from "./domain.js";

type Actor=Pick<Principal,"uid"|"tenantId">;
const json=(value:unknown)=>JSON.stringify(value);
const asJson=(value:unknown)=>JSON.parse(json(value));
export class ObjectStore {
  private constructor(private ledger:ProjectLedger,private state:ObjectView){}
  static async open(tx:Sql,actor:Actor,workspace:string,write:boolean){
    const ledger=await ProjectLedger.open(tx,actor,workspace,"generic",write);
    const state=ObjectView.parse({revision:ledger.revision,binding:ledger.binding??undefined,history:[],
      nodes:ledger.entries("node"),tasks:ledger.entries("task")});
    expire(state.tasks,new Date().toISOString());
    return new ObjectStore(ledger,state);
  }
  async version(revision:number){
    const snapshot=await this.ledger.snapshot(revision,"draft");
    return snapshot?ObjectVersion.parse(snapshot):null;
  }
  async view(warning?:string){
    return ObjectView.parse({...this.state,history:await this.ledger.history(60),warning});
  }
  private async save(action:string,mutation?:Mutation){
    const s=this.state;
    s.revision=await this.ledger.save(s,s.binding,{action,id:mutation?.id,summary:mutation?.summary??s.binding!.definition.id,
      snapshot:action==="draft"?mutation?.version:mutation?.task});
  }
  async manage(command:ObjectCommand,binding?:ObjectBinding){
    if(command.revision!==this.state.revision)return this.view("项目已变更，请刷新后重试");
    try{
      if(command.action==="bind"){
        ensure(binding && !this.state.binding && isDeepStrictEqual(command.definition,binding.definition),"应用版本不匹配或项目已绑定");
        this.state.binding=binding;
        await this.save(command.action);
      }else{
        ensure(!binding,"不能覆盖已绑定的应用");
        await this.save(command.action,changeObject(this.state,command));
      }
      return this.view();
    }catch(e){if(e instanceof ObjectConflict)return this.view(e.message);throw e;}
  }
  async invoke(definition:AgentDefinition,access:StepAccess,taskId:string|undefined,runId:string,messageId:string,op:ObjectOperation){
    const s=this.state,binding=s.binding;
    try{
      ensure(binding && binding.definition.id===definition.id && binding.definition.version===definition.version &&
        isDeepStrictEqual(definition.objectPolicy,binding.policy),"应用与项目绑定版本不一致");
      const p=binding.policy,task=s.tasks.find(t=>t.id===taskId);
      ensure(task?.status==="active","请先启动项目中的任务");
      const node=s.nodes.find(n=>n.id===op.id);
      let data:unknown;
      if(op.action==="context"){
        data={task,role:access.label,writes:access.writes,policy:p,nodes:s.nodes.map(n=>({
          id:n.id,kind:(n.current??n.draft)?.kind,title:(n.current??n.draft)?.title,
          version:n.current?.version,draftVersion:n.draft?.version,stale:n.stale
        }))};
      }else if(op.action==="read"){
        ensure(access.content && node,"无法读取该对象");
        const incoming=s.nodes.filter(n=>n.current?.links.some(l=>l.target===node.id)).map(n=>n.id);
        data={node,incoming,affected:[...affected(p,s.nodes,node.id)]};
      }else{
        const draft=op.draft;
        ensure(access.content && draft && access.writes.includes(draft.kind),"当前角色无权起草此类型");
        ensure(!task.objectId || op.id===task.objectId,"此任务仅可修改指定对象");
        const prior=s.nodes.find(n=>n.draft?.runId===runId && n.draft.version===(op.revision??-1)+1 && (!op.id||n.id===op.id));
        if(prior?.draft){
          const {kind,title,values,links}=prior.draft;
          if(isDeepStrictEqual(draft,{kind,title,values,links}))return ObjectResult.parse({status:"ok",revision:s.revision,data:{id:prior.id,version:prior.draft.version}});
        }
        if(op.revision!==s.revision)return ObjectResult.parse({status:"conflict",revision:s.revision,reason:"请重新读取 context"});
        const change=changeObject(s,{action:"draft",id:op.id,revision:op.revision,draft},{taskId:task.id,runId,messageId});
        await this.save("draft",change);
        data={id:change.id,version:change.version!.version,blocks:change.version!.blocks,warnings:change.version!.warnings};
      }
      return ObjectResult.parse({status:"ok",revision:s.revision,data:asJson(data)});
    }catch(e){
      if(e instanceof ObjectConflict)return ObjectResult.parse({status:"blocked",revision:s.revision,reason:e.message});
      throw e;
    }
  }
}
