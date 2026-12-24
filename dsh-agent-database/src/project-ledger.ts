import type {Sql} from "./index.js";
import {isDeepStrictEqual} from "node:util";

const columns="tenant_id,owner_uid,workspace_id,space";
const where="tenant_id=$1 AND owner_uid=$2 AND workspace_id=$3 AND space=$4";
type Entry={id:string};
type Change={action:string;id?:string;summary:string;snapshot?:unknown};
type Category="class"|"point"|"feedback"|"evidence"|"approval";
type Snapshot={nodes:Entry[];tasks:Entry[];collections?:Partial<Record<Category,Entry[]>>};
type Scope={tenantId:string;uid:string};
type Space="generic"|"teaching";

// One transaction owns the head lock, entries and revision log in one application space.
export class ProjectLedger {
  private previous=new Map<string,{data:unknown;ordinal:number;category:string}>();
  private constructor(private tx:Sql,readonly args:string[],public revision:number,public binding:unknown){}
  static async scope(tx:Sql,actor:Scope,workspace:string,space:Space){
    const args=[actor.tenantId,actor.uid,workspace.toLowerCase(),space];
    await tx.query("SELECT set_config('objects.tenant',$1,true),set_config('objects.uid',$2,true),"+
      "set_config('objects.workspace',$3,true),set_config('objects.space',$4,true)",args);
    return args;
  }
  static async open(tx:Sql,actor:Scope,workspace:string,space:Space,write:boolean){
    const args=await ProjectLedger.scope(tx,actor,workspace,space);
    if(write)await tx.query("INSERT INTO run_control.object_projects("+columns+") VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",args);
    const [head]=(await tx.query<{revision:number;binding:unknown}>("SELECT revision,binding FROM run_control.object_projects WHERE "+where+
      (write?" FOR UPDATE":" FOR SHARE"),args)).rows;
    const ledger=new ProjectLedger(tx,args,head?.revision??0,head?.binding);
    if(head?.revision){
      const rows=(await tx.query<{id:string;ordinal:number;data:unknown;category:string}>("SELECT id,ordinal,category,data FROM run_control.object_entries WHERE "+where+
        " ORDER BY ordinal,id",args)).rows;
      for(const row of rows)ledger.previous.set(row.id,row);
    }
    return ledger;
  }
  entries(category:"node"|"task"|Category){
    return [...this.previous.values()].filter(r=>r.category===category).map(r=>r.data);
  }
  async snapshot(revision:number,action?:string){
    const [row]=(await this.tx.query("SELECT snapshot FROM run_control.object_history WHERE "+where+
      " AND revision=$5"+(action?" AND action=$6":""),[...this.args,revision,...(action?[action]:[])])).rows;
    return row?.snapshot;
  }
  async history(limit:number){
    return (await this.tx.query("SELECT revision,action,id,summary,created_at FROM run_control.object_history WHERE "+where+
      " AND revision<=$5 ORDER BY revision DESC LIMIT $6",[...this.args,this.revision,limit])).rows
      .map(r=>({id:r.id??undefined,revision:r.revision,summary:String(r.summary),action:r.action,at:new Date(String(r.created_at)).toISOString()}));
  }
  private async flush(state:Snapshot){
    const entries=[...state.nodes.map((data,ordinal)=>({data,ordinal,category:"node"})),
      ...state.tasks.map((data,ordinal)=>({data,ordinal,category:"task"})),
      ...Object.entries(state.collections??{}).flatMap(([category,items])=>items.map((data,ordinal)=>({data,ordinal,category})))];
    const next=new Map(entries.map(e=>[e.data.id,e]));
    if(next.size!==entries.length)throw Error("Duplicate project entry");
    const removed=[...this.previous.keys()].filter(id=>!next.has(id));
    if(removed.length)await this.tx.query("DELETE FROM run_control.object_entries WHERE "+where+" AND id=ANY($5::text[])",[...this.args,removed]);
    const dirty=entries.filter(e=>{
      const old=this.previous.get(e.data.id);
      return old?.category!==e.category || old.ordinal!==e.ordinal || !isDeepStrictEqual(e.data,old.data);
    });
    if(dirty.length)await this.tx.query("INSERT INTO run_control.object_entries("+columns+",id,category,ordinal,data) "+
      "SELECT $1,$2,$3,$4,item->'data'->>'id',item->>'category',(item->>'ordinal')::int,item->'data' FROM jsonb_array_elements($5::jsonb) item "+
      "ON CONFLICT("+columns+",id) DO UPDATE SET data=EXCLUDED.data,ordinal=EXCLUDED.ordinal",
      [...this.args,JSON.stringify(dirty)]);
    this.previous=structuredClone(next);
  }
  async save(state:Snapshot,binding:unknown,change:Change){
    const result=await this.tx.query("UPDATE run_control.object_projects SET revision=revision+1,binding=$5 WHERE "+where+
      " AND revision=$6 RETURNING revision",[...this.args,JSON.stringify(binding),this.revision]);
    if(!result.rows.length)throw Error("Project revision lock lost");
    await this.flush(state);
    this.revision++;
    await this.tx.query("INSERT INTO run_control.object_history("+columns+",revision,action,id,summary,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [...this.args,this.revision,change.action,change.id??null,change.summary,JSON.stringify(change.snapshot??null)]);
    return this.revision;
  }
  async initialize(state:Snapshot,binding:unknown,revision:number){
    if(this.revision!==0)throw Error("Cannot replace a populated project");
    const updated=await this.tx.query("UPDATE run_control.object_projects SET revision=$5,binding=$6 WHERE "+where+
      " AND revision=0 RETURNING revision",[...this.args,revision,JSON.stringify(binding)]);
    if(!updated.rows.length)throw Error("Lost project import lock");
    await this.flush(state);
    this.revision=revision;
    this.binding=binding;
  }
}
