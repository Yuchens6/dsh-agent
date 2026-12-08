import { v7 as uuid } from "uuid";
import { FileChange, type FileDiff, type WorkspaceAuthorization } from "@dsh-agent/contracts";
import type { Sql } from "./database.js";
import { textDiff } from "./diff.js";
export type ChangeOrigin=Pick<WorkspaceAuthorization,"runId"|"attempt"> & Partial<Pick<WorkspaceAuthorization,"sessionId">>;
export const TEXT_MEDIA_TYPE="text/plain; charset=utf-8";
export const HISTORY_BYTES=16*1024*1024;
export function changeView(row:Record<string,unknown>):FileChange {
  return FileChange.parse({id:row.id,workspaceId:row.workspace_id,path:row.path,source:row.source,runId:row.run_id,attempt:row.attempt,
    kind:row.kind,createdAt:new Date(row.created_at as string).toISOString(),beforeVersion:row.before_version,afterVersion:row.after_version,
    beforeBytes:row.before_bytes,afterBytes:row.after_bytes,beforeMediaType:row.before_media_type,afterMediaType:row.after_media_type,
    diffStatus:row.diff_status==="text" && Date.now()-new Date(row.created_at as string).getTime()>30*86400_000?"expired":row.diff_status});
}
export function diffView(row:Record<string,unknown>):FileDiff {
  const change=changeView(row);
  return {change,...(change.diffStatus==="text"?textDiff(String(row.before_text??""),String(row.after_text??"")):
    {lines:[],addedLines:0,removedLines:0,algorithm:"none" as const,truncated:false})};
}
export async function recordChange(tx:Sql,workspaceId:string,filename:string,
  before:{version:string;bytes:number;mediaType:string;content:string|null}|null,
  after:{version:string;bytes:number;mediaType:string;content:string|null}|null,origin?:ChangeOrigin) {
  const binary=Boolean(before && before.mediaType!==TEXT_MEDIA_TYPE || after && after.mediaType!==TEXT_MEDIA_TYPE);
  const unchanged=!binary && before!==null && after!==null && before.content===after.content;
  const status=binary?"binary":unchanged?"unchanged":"text";
  const beforeText=status==="text"?before?.content??null:null,afterText=status==="text"?after?.content??null:null;
  const changeId=uuid();
  await tx.query("INSERT INTO workspace.file_changes(id,workspace_id,path,source,run_id,attempt,kind,before_version,after_version,before_bytes,after_bytes,before_media_type,after_media_type,diff_status,before_text,after_text,snapshot_bytes) "+
    "VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)",
    [changeId,workspaceId,filename,origin?"agent":"user",origin?.runId??null,origin?.attempt??null,!before?"added":!after?"deleted":unchanged?"unchanged":"modified",
      before?.version??null,after?.version??null,before?.bytes??0,after?.bytes??0,before?.mediaType??null,after?.mediaType??null,status,beforeText,afterText,
      Buffer.byteLength(beforeText??"")+Buffer.byteLength(afterText??"")]);
  if(origin?.sessionId && after) await tx.query(
    "INSERT INTO workspace.session_files(workspace_id,session_id,path,last_version,last_run_id,last_change_id) VALUES($1,$2,$3,$4,$5,$6) "+
    "ON CONFLICT(workspace_id,session_id,path) DO UPDATE SET last_version=EXCLUDED.last_version,last_run_id=EXCLUDED.last_run_id,last_change_id=EXCLUDED.last_change_id,updated_at=clock_timestamp()",
    [workspaceId,origin.sessionId,filename,after.version,origin.runId,changeId]);
  // Same workspace lock as file publication. Evict old bodies, never change attribution/versions.
  await tx.query("UPDATE workspace.file_changes SET before_text=NULL,after_text=NULL,snapshot_bytes=0,diff_status='expired' WHERE workspace_id=$1 AND diff_status='text' AND created_at<clock_timestamp()-interval '30 days'",[workspaceId]);
  await tx.query("UPDATE workspace.file_changes SET before_text=NULL,after_text=NULL,snapshot_bytes=0,diff_status='expired' WHERE id IN "+
    "(SELECT id FROM (SELECT id,sum(snapshot_bytes) OVER (ORDER BY id DESC) AS total FROM workspace.file_changes WHERE workspace_id=$1 AND diff_status='text') ranked WHERE total>$2)",[workspaceId,HISTORY_BYTES]);
}
