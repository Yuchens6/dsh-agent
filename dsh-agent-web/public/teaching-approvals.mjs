const labels={waiting:"等待教师确认",ready:"可以继续",running:"续办中",interrupted:"续办中断",completed:"已完成",canceled:"已取消"};
const terminal=a=>["completed","canceled"].includes(a.state);
export const activeApproval=(s,id)=>s.approvals?.find(a=>a.taskId===id&&!terminal(a));
export function blockingIssues(s,v){
  return (s.feedback??[]).filter(f=>f.id===v.id && !f.resolvedAt &&
    (f.version===v.version || f.category!=="citation" || v.citations.includes(f.citationId)));
}
export function approvals(s,{$,small,row,box,input,button,api,path,submit,focus,launch,definition}){
  const items=s.approvals??[],active=items.filter(a=>!terminal(a)).reverse();
  const preview=$("div",{class:"qh-detail","aria-live":"polite"});
  const audit=async()=>{
    const info=await api(path+"/storage");
    const format={legacy:"早期教学项目",embedded:"嵌入式项目记录",rows:"按行存储"}[info.format];
    preview.replaceChildren(small(format+" · 已核验证据 "+info.evidence+" 条 · 未归档 "+info.missing+
      " 条 · 本人资料库历史合并 "+info.merged+" 条"));
    if(info.missing||info.format!=="rows"){
      preview.append(small("历史证据将按教材归档到本人的资料库，保留项目编号、引用和原始修订。"),
        row(button("迁移并检查",async()=>{
          const next=await submit({action:"migrateEvidence"},"确认迁移当前项目并补齐历史核验证据？");
          if(next)document.querySelector(".qh-approvals .qh-audit")?.click();
        },"button primary compact")));
    }else preview.append(small("当前项目无待迁移记录。"));
  };
  const summary=a=>{
    const task=s.tasks.find(t=>t.id===a.taskId);
    const cls=s.classes.find(c=>c.id===task?.classroomId);
    return [task?.lesson?"第 "+task.lesson+" 课":"单元",cls?.name??"通用",a.label,a.artifact?
      a.artifact.id+" v"+a.artifact.version:(a.pointIds?.length??0)+" 项知识点"].join(" · ");
  };
  const card=a=>{
    const reason=input(a.reason??"");
    const send=(decision,ask)=>submit({action:"approval",id:a.id,decision,reason:reason.value.trim()||undefined},ask);
    const task=s.tasks.find(t=>t.id===a.taskId);
    const v=a.artifact&&s.nodes.find(n=>n.id===a.artifact.id);
    const selected=s.points?.filter(p=>a.pointIds?.includes(p.id))??[];
    const pending=selected.filter(p=>p.status==="pending").length;
    const next=a.decision==="return"?a.stepId:a.next;
    const resume=()=>launch(definition,a.taskId,[
      a.decision==="return"?"按教师退回意见重新处理本步。":"请从已批准的下一步继续备课。",
      "先读取当前任务的 context，沿用已发布版本和已审核知识点，不重复前序工作。",
      a.reason?"教师意见："+a.reason:"",task?.constraints??""
    ].filter(Boolean).join("\n"));
    return $("article",{class:"qh-entry"},row($("strong",{},summary(a)),$("span",{class:"qh-badge "+(a.state==="ready"?"verified":"pending")},labels[a.state])),
      small(new Date(a.createdAt).toLocaleString()+" · "+(next?"续办步骤 "+next:"已到最后一步")),
      a.state==="waiting"?[
        v?row(small(v.draft?"请先编辑、复核或发布草稿。退回重做前请先拒绝草稿。":"确认已发布的产物后通过审批。"),
          button("查看产物",()=>focus(v.id),"button compact")):
          row(small("本批待审核 "+pending+" 项，已通过 "+selected.filter(p=>p.status==="approved").length+" 项。"),
            button("审核本批知识点",()=>focus(null,a.pointIds),"button compact")),
        box("教师意见（退回时必填）",reason),
        row(button("确认通过",()=>send("approve","确认本次审批？已完成的步骤不会重复运行。"),"button primary compact"),
          button("退回重做",()=>send("return","将从原步骤重新执行，确认退回？"),"button compact"))
      ]:null,
      a.reason?small("教师意见 · "+a.reason):null,
      a.state==="ready"?row(button("继续工作流",resume,"button primary compact",!definition),
        small("将打开新对话，请核对续办指令后发送。")):null,
      ["running","interrupted"].includes(a.state)?row(button("检查并重新授权",()=>send("retry","仅在上次运行中断时重新授权，确认已核对可能产生的内容？"),"button compact")):null,
      a.state!=="running"?row(button("取消审批",()=>send("cancel","结束本次续办？已保存的草稿和审核记录将保留。"),"quiet")):null);
  };
  return $("section",{class:"panel qh-approvals"},
    row($("h2",{},"审批待办 · "+active.length),button("检查历史资料",audit,"button compact qh-audit")),
    preview,active.map(card),
    items.some(terminal)?$("details",{},$("summary",{},"已结束的审批"),items.filter(terminal).reverse().map(a=>
      small(summary(a)+" · "+labels[a.state]+(a.reason?" · "+a.reason:"")))):null);
}
