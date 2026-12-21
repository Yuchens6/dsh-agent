import { v7 as uuid } from "uuid";
import { SkillCallPage, type SkillCallReport, type ExecutionInput } from "@dsh-agent/contracts";
import type { Sql } from "./database.js";
import { RunError } from "./repository.js";
export async function observeSkill(tx:Sql,row:Record<string,unknown>,input:ExecutionInput,stepId:string|null,report:SkillCallReport) {
  const existing=(await tx.query("SELECT * FROM run_control.skill_calls WHERE run_id=$1 AND attempt=$2 AND invocation_id=$3",[row.id,row.attempt,report.invocationId])).rows[0];
  if(report.phase==="started") {
    if(existing)throw new RunError(409,"INVALID_STATE");
    if(report.operation==="resource" && report.trigger!=="model")throw new RunError(400,"INVALID_REQUEST");
    if(report.operation==="load" && report.resourcePath!==null)throw new RunError(400,"INVALID_REQUEST");
    const inline=input.definition.skills.find(s=>(s.name??s.id)===report.name),library=input.skillLibrary?.find(s=>s.name===report.name),skill=inline??library;
    await tx.query("INSERT INTO run_control.skill_calls(id,run_id,attempt,invocation_id,step_id,name,skill_id,version,source,operation,trigger,resource_path,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'running')",
      [uuid(),row.id,row.attempt,report.invocationId,stepId,report.name,skill?.id??null,skill?.version??null,inline?"inline":library?"library":null,report.operation,report.trigger,report.resourcePath]);
  }else{
    if(!existing || existing.status!=="running" || existing.step_id!==stepId)throw new RunError(409,"INVALID_STATE");
    const skill=existing.source==="inline"?input.definition.skills.find(s=>s.id===existing.skill_id):input.skillLibrary?.find(s=>s.id===existing.skill_id);
    if(report.status==="succeeded") {
      const allowed=input.definition.workflow?.steps.find(s=>s.id===stepId)?.access?.skillIds;
      if(allowed && (!skill || !allowed.includes(skill.id))) throw new RunError(403,"FORBIDDEN");
      if(!skill || (existing.trigger==="user"?skill.invocation?.userInvocable===false:skill.invocation?.modelInvocable===false)&&existing.operation==="load")throw new RunError(403,"FORBIDDEN");
      if(existing.operation==="resource" && (existing.source!=="library" || !input.skillLibrary?.find(s=>s.id===existing.skill_id)?.resources.some(r=>r.path===existing.resource_path) ||
        !(await tx.query("SELECT 1 FROM run_control.skill_calls WHERE run_id=$1 AND attempt=$2 AND step_id IS NOT DISTINCT FROM $3 AND skill_id=$4 AND name=$5 AND version=$6 AND source='library' AND operation='load' AND status='succeeded' LIMIT 1",[row.id,row.attempt,stepId,existing.skill_id,existing.name,existing.version])).rows.length))throw new RunError(403,"FORBIDDEN");
    }
    await tx.query("UPDATE run_control.skill_calls SET status=$4,completed_at=clock_timestamp(),duration_ms=$5,error_code=$6 WHERE run_id=$1 AND attempt=$2 AND invocation_id=$3",
      [row.id,row.attempt,report.invocationId,report.status,report.durationMs,report.errorCode]);
  }
}
export async function skillPage(tx:Sql,row:Record<string,unknown>,query:{limit:number;after?:string}) {
  const rows=(await tx.query("SELECT *,clock_timestamp() AS observed_at FROM run_control.skill_calls WHERE run_id=$1 AND ($2::uuid IS NULL OR id<$2) ORDER BY id DESC LIMIT $3",[row.id,query.after??null,query.limit+1])).rows;
  return SkillCallPage.parse({items:rows.slice(0,query.limit).map(r=>{
    const interrupted=r.status==="running" && (row.state!=="running" || r.attempt!==row.attempt ||
      new Date(row.lease_expires_at as string).getTime()<=new Date(r.observed_at as string).getTime() || new Date(row.deadline_at as string).getTime()<=new Date(r.observed_at as string).getTime());
    return {id:r.id,runId:row.id,messageId:row.message_id,sessionId:row.session_id,attempt:r.attempt,stepId:r.step_id,name:r.name,skillId:r.skill_id,version:r.version,source:r.source,
      operation:r.operation,trigger:r.trigger,resourcePath:r.resource_path,status:interrupted?"interrupted":r.status,startedAt:new Date(r.started_at as string).toISOString(),
      completedAt:r.completed_at?new Date(r.completed_at as string).toISOString():null,durationMs:r.duration_ms,errorCode:interrupted?"RESULT_UNCONFIRMED":r.error_code};
  }),nextCursor:rows.length>query.limit?rows[query.limit-1]!.id:null});
}
