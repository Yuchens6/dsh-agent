const states={running:"进行中",succeeded:"成功",failed:"失败",interrupted:"结果未确认"};
export function skillCallSummary(call) {
  return `${call.name ?? "无效技能名"}${call.version ? " · v" + call.version : ""} · ${call.operation === "load" ? "加载技能" : "读取资料"} · ${call.trigger === "user" ? "用户显式调用" : "模型调用"} · ${states[call.status] ?? "未知"} · ${call.durationMs === null ? "耗时未知" : call.durationMs + " ms"}`;
}
export function mountSkillCalls(parent,{$,button,api,sessionId,currentRunId}) {
  const panel=$("section",{class:"panel file-changes","aria-label":"技能调用历史"}),select=$("select",{"aria-label":"选择技能调用所属运行"}),list=$("div"),status=$("p",{class:"small muted",role:"status"});
  let runId=currentRunId??"",cursor=null,runCursor=null,pinned=false,epoch=0,busy=false;
  const runs=new Map();
  const more=button("更多技能调用",()=>load(true));more.hidden=true;
  const older=button("更早运行",()=>loadRuns(true));older.hidden=true;
  panel.append($("h3",{},"技能调用历史"),$("p",{class:"small muted"},"记录实际加载或读取操作，不代表模型遵循了技能的全部指令。"),
    $("div",{class:"actions"},select,button("刷新",()=>refresh()),older),status,list,more);parent.append(panel);
  function options(){
    const all=[...runs.values()];if(runId&&!runs.has(runId))all.unshift({id:runId});
    select.replaceChildren(...all.map(r=>$("option",{value:r.id},`${r.createdAt?new Date(r.createdAt).toLocaleString()+" · ":""}${r.id}`)));select.value=runId;older.hidden=!runCursor;
  }
  async function loadRuns(append=false){
    const page=await api(`/runs?sessionId=${sessionId}&limit=100${append&&runCursor?"&after="+runCursor:""}`);
    if(!panel.isConnected)return;
    page.items.forEach(r=>runs.set(r.id,r));runCursor=page.nextCursor;runId ||= page.items[0]?.id??"";options();
  }
  const rows=new Map();
  async function load(append=false){
    const version=++epoch,selected=runId;if(!selected){status.textContent="尚无运行。";return;}
    const page=await api(`/runs/${selected}/skills?limit=20${append&&cursor?"&after="+cursor:""}`);
    if(!panel.isConnected||version!==epoch||selected!==runId)return;
    if(!append)rows.clear();page.items.forEach(c=>rows.set(c.id,c));cursor=page.nextCursor;more.hidden=!cursor;
    list.replaceChildren(...[...rows.values()].map(c=>$("article",{class:"change-row"},$("strong",{},skillCallSummary(c)),
      $("p",{class:"small muted"},`开始：${new Date(c.startedAt).toLocaleString()} · 结束：${c.completedAt?new Date(c.completedAt).toLocaleString():"未确认"} · 尝试 ${c.attempt}${c.stepId?" · 步骤 "+c.stepId:""}`),
      $("p",{class:"small muted change-version"},`技能编号：${c.skillId??"未匹配授权技能"} · 来源：${c.source==="library"?"技能库":c.source==="inline"?"内嵌技能":"未知"}${c.resourcePath?" · 资料："+c.resourcePath:""}${c.errorCode?" · "+c.errorCode:""}`))));
    status.textContent=rows.size?"调用记录已更新；结果未确认的操作不计为成功。":"暂无调用记录；接入前的调用不会补录。";
  }
  async function refresh(activeId){
    if(busy||!panel.isConnected)return;busy=true;
    try{
      if(activeId&&!pinned&&activeId!==runId){runId=activeId;cursor=null;rows.clear();options();}
      if(!runs.size)await loadRuns();
      // Leave paginated history in place until the user refreshes; active first-page status updates automatically.
      if(activeId&&rows.size>20)return;
      await load();
    }catch(error){if(panel.isConnected)status.textContent="技能调用加载失败："+error.message;}finally{busy=false;}
  }
  select.addEventListener("change",()=>{pinned=true;runId=select.value;cursor=null;void load().catch(e=>{if(panel.isConnected)status.textContent=e.message;});});
  void refresh();return{refresh};
}
