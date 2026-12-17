import { randomUUID } from "node:crypto";
import { FileSummaryFinish } from "@dsh-agent/contracts";
import type { Database, Sql } from "./database.js";
import type { BlobStore } from "./storage.js";
import { summaryText } from "./summary-text.js";
import { WorkspaceError } from "./errors.js";

export async function enqueueSummary(tx:Sql,workspaceId:string,path:string,version:string) {
  await tx.query("INSERT INTO workspace.file_summaries(workspace_id,path,version) VALUES($1,$2,$3) ON CONFLICT(workspace_id,path) DO UPDATE "+
    "SET version=EXCLUDED.version,state='pending',summary=NULL,partial=false,attempts=0,lease_id=NULL,lease_until=NULL,available_at=now(),updated_at=now() WHERE workspace.file_summaries.version<>EXCLUDED.version",[workspaceId,path,version]);
}
export class FileSummaries {
  constructor(private db: Database, private blobs: BlobStore,
    private changed?: (workspace: string, path: string) => Promise<void>) {}
  async claim(){
    const row=await this.db.transaction(async tx=>{
      await tx.query("UPDATE workspace.file_summary_attempts SET state='unknown',finished_at=now() WHERE state='running' AND started_at<now()-interval '2 minutes'");
      await tx.query("UPDATE workspace.file_summaries SET state='failed' WHERE state='running' AND lease_until<now() AND attempts>=3");
      const candidate=(await tx.query("SELECT q.*,f.size_bytes,f.media_type,b.object_key FROM workspace.file_summaries q JOIN workspace.files f ON f.workspace_id=q.workspace_id AND f.path=q.path AND f.blob_id=q.version "+
        "JOIN workspace.blobs b ON b.id=f.blob_id WHERE q.attempts<3 AND ((q.state='pending' AND q.available_at<=now()) OR (q.state='running' AND q.lease_until<now())) ORDER BY q.available_at LIMIT 1 FOR UPDATE OF q SKIP LOCKED")).rows[0];
      if(!candidate)return null;const leaseId=randomUUID();
      await tx.query("UPDATE workspace.file_summaries SET state='running',attempts=attempts+1,lease_id=$3,lease_until=now()+interval '2 minutes',updated_at=now() WHERE workspace_id=$1 AND path=$2",[candidate.workspace_id,candidate.path,leaseId]);
      await tx.query("INSERT INTO workspace.file_summary_attempts(lease_id,workspace_id,version) VALUES($1,$2,$3)",[leaseId,candidate.workspace_id,candidate.version]);
      return {...candidate,leaseId} as Record<string,unknown> & {leaseId:string};
    });
    if(!row)return {job:null};
    let bytes:Uint8Array;
    try{bytes=await this.blobs.get(String(row.object_key),Number(row.size_bytes));if(bytes.length!==Number(row.size_bytes))throw new Error();}
    catch{await this.finish({workspaceId:row.workspace_id,path:row.path,version:row.version,leaseId:row.leaseId,state:"failed",model:"unassigned",usage:[]});return {job:null};}
    try{
      const text=await summaryText(bytes,String(row.media_type));
      await this.db.query("UPDATE workspace.file_summaries SET partial=$4 WHERE workspace_id=$1 AND path=$2 AND lease_id=$3",[row.workspace_id,row.path,row.leaseId,text.partial]);
      return {job:{workspaceId:String(row.workspace_id),path:String(row.path),version:String(row.version),leaseId:row.leaseId,...text}};
    }catch{
      await this.db.transaction(async tx=>{
        await tx.query("UPDATE workspace.file_summaries SET state='unsupported',updated_at=now() WHERE workspace_id=$1 AND path=$2 AND lease_id=$3",[row.workspace_id,row.path,row.leaseId]);
        await tx.query("UPDATE workspace.file_summary_attempts SET state='unsupported',finished_at=now() WHERE lease_id=$1",[row.leaseId]);
      });return {job:null};
    }
  }
  async finish(input:unknown){
    const data=FileSummaryFinish.parse(input);
    if(data.text && (!data.text.isWellFormed() || data.text.includes("\0")))throw new WorkspaceError(400,"INVALID_REQUEST");
    const result = await this.db.transaction(async tx=>{
      const attempt=(await tx.query("SELECT * FROM workspace.file_summary_attempts WHERE lease_id=$1 AND workspace_id=$2 AND version=$3 FOR UPDATE",[data.leaseId,data.workspaceId,data.version])).rows[0];
      if(!attempt)throw new WorkspaceError(409,"LEASE_LOST");
      if(attempt.state==='ready' || attempt.state==='failed'){
        const current=await tx.query("SELECT 1 FROM workspace.file_summaries q WHERE workspace_id=$1 AND path=$2 AND version=$3 AND lease_id=$4 AND EXISTS(SELECT 1 FROM workspace.files f WHERE f.workspace_id=q.workspace_id AND f.path=q.path AND f.blob_id=q.version)",[data.workspaceId,data.path,data.version,data.leaseId]);
        return {accepted:current.rows.length>0};
      }
      await tx.query("UPDATE workspace.file_summary_attempts SET state=$2,model=$3,usage=$4,finished_at=now() WHERE lease_id=$1",[data.leaseId,data.state,data.model,JSON.stringify(data.usage)]);
      const changed=await tx.query("UPDATE workspace.file_summaries q SET state=CASE WHEN $5='failed' AND attempts<3 THEN 'pending' ELSE $5 END,summary=$6,available_at=now()+interval '10 seconds',updated_at=now() "+
        "WHERE workspace_id=$1 AND path=$2 AND version=$3 AND lease_id=$4 AND state='running' AND lease_until>now() "+
        "AND EXISTS(SELECT 1 FROM workspace.files f WHERE f.workspace_id=q.workspace_id AND f.path=q.path AND f.blob_id=q.version) RETURNING version",
        [data.workspaceId,data.path,data.version,data.leaseId,data.state,data.state==='ready'?data.text:null]);
      return {accepted:changed.rows.length>0};
    });
    if (result.accepted) void this.changed?.(data.workspaceId, data.path).catch(() => {});
    return result;
  }
}
