import {randomUUID} from "node:crypto";
import type {TeachingState,TeachingTask,TeachingApproval,TeachingCommand,AgentDefinition,TeachingVersion} from "@dsh-agent/contracts";
import {check,find,ref,type Origin} from "./network.js";
import {blockers} from "./quality.js";

export function pending(s:TeachingState,taskId:string){
  return s.approvals?.find(a=>a.taskId===taskId && a.state!=="completed" && a.state!=="canceled");
}
export function pause(s:TeachingState,task:TeachingTask,origin:Origin,role:string,definition:AgentDefinition|undefined,
    target:{version:TeachingVersion}|{points:{id:string}[]}){
  const steps=definition?.workflow?.steps;
  const index=steps?.findIndex(step=>step.id===role)??-1;
  if(!steps || index<0 || !definition)return;
  const step=steps[index]!;
  if("version" in target && !step.access?.pauseAfterDraft)return;
  const previous=pending(s,task.id);
  if(previous){
    check(previous.state==="running" && previous.continuationRun===origin.runId,"已有待处理的审批");
    previous.state="completed";previous.updatedAt=new Date().toISOString();
  }
  const approval:TeachingApproval={id:randomUUID(),taskId:task.id,runId:origin.runId,createdAt:new Date().toISOString(),
    definition:{id:definition.id,version:definition.version},stepId:role,label:step.access?.label??role,
    state:"waiting",next:steps[index+1]?.id,...("version" in target?{artifact:ref(target.version)}:{pointIds:target.points.map(p=>p.id)})};
  (s.approvals??=[]).push(approval);
  return approval.id;
}
function approved(s:TeachingState,a:TeachingApproval){
  if(a.artifact){
    const node=find(s,a.artifact.id),v=node?.current;
    check(v && v.taskId===a.taskId && v.proposalVersion===a.artifact.version && !node?.draft && !node?.stale.length &&
      (!a.approvedVersion || v.version===a.approvedVersion) && !blockers(s,v).length,
      "请先复核并发布本次提议，确认上游和质量问题已处理");
    a.approvedVersion=v.version;
  }else{
    const points=s.points?.filter(p=>a.pointIds?.includes(p.id))??[];
    check(points.length===a.pointIds?.length && points.every(p=>p.status!=="pending") && points.some(p=>p.status==="approved"),
      "请处理本批全部候选，至少通过一项，或退回本步");
  }
}
export function decideApproval(s:TeachingState,op:Extract<TeachingCommand,{action:"approval"}>){
  const a=s.approvals?.find(item=>item.id===op.id);
  check(a && pending(s,a.taskId)===a,"审批已经结束或不存在");
  check(a.state!=="running","续办正在执行，请先停止该运行");
  if(op.decision==="cancel"){
    a.state="canceled";
  }else if(op.decision==="retry"){
    check(a.state==="interrupted" && a.decision,"仅中断的续办可以重试");
    if(a.decision==="approve")approved(s,a);
    a.state="ready";
  }else{
    check(a.state==="waiting","此审批已处理");
    if(op.decision==="approve"){
      approved(s,a);
      a.state=a.next?"ready":"completed";
    }else{
      check(op.reason,"请填写退回原因");
      if(a.artifact){
        const node=find(s,a.artifact.id);
        check(!node?.draft && node?.current?.proposalVersion!==a.artifact.version,"请先拒绝本步草稿再退回重做");
      }
      if(a.pointIds)check(!s.points?.some(p=>a.pointIds!.includes(p.id)&&p.status==="pending"),"请先处理本次知识点候选");
      a.state="ready";
    }
    a.decision=op.decision;
  }
  a.reason=op.reason??a.reason;
  a.updatedAt=new Date().toISOString();
  return {approvalId:a.id,decision:op.decision,reason:op.reason};
}
export function claimApproval(s:TeachingState,task:TeachingTask,definition:AgentDefinition,runId:string){
  const a=pending(s,task.id);
  if(!a)return;
  check(a.state==="ready" && a.decision && a.definition?.id===definition.id && a.definition.version===definition.version,
    "请先处理当前任务的待办");
  const stepId=a.decision==="approve"?a.next:a.stepId;
  check(stepId && definition.workflow?.steps.some(step=>step.id===stepId),"续办步骤与工作流不匹配");
  if(a.decision==="approve")approved(s,a);
  a.state="running";a.continuationRun=runId;a.updatedAt=new Date().toISOString();
  return {id:a.id,stepId,decision:a.decision,reason:a.reason};
}
