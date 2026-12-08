import type { Sql } from "./database.js";

// Maintenance-only bridge; normal requests never query another service's database.
export async function backfillSessionFiles(workspace:Sql,runs:Sql) {
  const high=(await workspace.query("SELECT id FROM workspace.file_changes ORDER BY id DESC LIMIT 1")).rows[0]?.id;
  let after:string|null=null,scanned=0,linked=0,skipped=0;
  if(!high)return {scanned,linked,skipped};
  while(true){
    const changes:Record<string,unknown>[]=(await workspace.query("SELECT c.id,c.workspace_id,c.path,c.run_id,c.after_version,c.created_at,w.tenant_id,w.owner_uid FROM workspace.file_changes c JOIN workspace.workspaces w ON w.id=c.workspace_id "+
      "WHERE c.source='agent' AND c.after_version IS NOT NULL AND ($1::uuid IS NULL OR c.id>$1) AND c.id<=$2 ORDER BY c.id LIMIT 200",[after,high])).rows;
    if(!changes.length)break;
    const runIds=[...new Set(changes.map(c=>c.run_id))];
    const found=(await runs.query("SELECT id,session_id,tenant_id,owner_uid,execution_input #>> '{context,binding,workspaceId}' AS workspace_id FROM run_control.runs WHERE id=ANY($1::uuid[])",[runIds])).rows;
    const byId=new Map(found.map(r=>[r.id,r]));
    for(const change of changes){
      scanned++;const run=byId.get(change.run_id);
      if(!run || run.workspace_id!==change.workspace_id || run.tenant_id!==change.tenant_id || run.owner_uid!==change.owner_uid){skipped++;continue;}
      const result=await workspace.query("INSERT INTO workspace.session_files(workspace_id,session_id,path,last_version,last_run_id,last_change_id,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7) "+
        "ON CONFLICT(workspace_id,session_id,path) DO UPDATE SET last_version=EXCLUDED.last_version,last_run_id=EXCLUDED.last_run_id,last_change_id=EXCLUDED.last_change_id,updated_at=EXCLUDED.updated_at "+
        "WHERE workspace.session_files.last_change_id<EXCLUDED.last_change_id RETURNING path",
        [change.workspace_id,run.session_id,change.path,change.after_version,change.run_id,change.id,change.created_at]);
      linked+=result.rows.length;
      await workspace.query("INSERT INTO workspace.file_summaries(workspace_id,path,version) SELECT workspace_id,path,blob_id FROM workspace.files WHERE workspace_id=$1 AND path=$2 ON CONFLICT(workspace_id,path) DO NOTHING",[change.workspace_id,change.path]);
    }
    after=String(changes.at(-1)!.id);
  }
  return {scanned,linked,skipped};
}
