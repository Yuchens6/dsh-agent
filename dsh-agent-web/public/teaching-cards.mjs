const version=n=>n.draft??n.current;
const labels={text:"内容",goals:"目标",minutes:"分钟",activity:"活动",answer:"答案",explanation:"解析",difficulty:"难度",knowledge:"知识点"};
function diff(before,after){
  return Object.keys(labels).filter(k=>JSON.stringify(before?.[k])!==JSON.stringify(after?.[k]))
    .map(k=>[labels[k],before?.[k]??"—",after?.[k]??"—"]);
}
export function syncSelection(n,{$,button,send}){
  const v=n.draft;
  if(!v?.sync || !n.current)return null;
  const selected=new Set(v.sync.changed);
  const count=$("small",{}),apply=button("仅保留勾选的修改",()=>{
    if(!selected.size)throw Error("请至少选择一项修改，或拒绝整份草稿。");
    return send({action:"selectParts",id:n.id,version:v.version,parts:[...selected]},
      "未勾选的片段将保留原文，生成新的待确认草稿。继续？");
  },"button compact");
  function update(event){
    count.textContent="已选 "+selected.size+" / "+v.sync.changed.length;
    apply.disabled=!selected.size||selected.size===v.sync.changed.length;
    const parent=event?.target.closest(".qh-entry,.qh-chat-card");
    if(parent)for(const action of parent.querySelectorAll("button")){
      if(!["确认并发布","复核此版本"].includes(action.textContent))continue;
      if(action.dataset.originalDisabled===undefined)action.dataset.originalDisabled=String(action.disabled);
      action.disabled=action.dataset.originalDisabled==="true" || selected.size!==v.sync.changed.length;
    }
  }
  update();
  return $("div",{class:"qh-changes"},$("strong",{},"同步建议 · 逐项对照"),
    v.sync.changed.map(id=>{
      const before=n.current.parts.find(p=>p.id===id),after=v.parts.find(p=>p.id===id);
      return $("div",{class:"qh-change"},$("label",{},$("input",{type:"checkbox",checked:true,onChange:e=>{
        if(e.target.checked)selected.add(id);else selected.delete(id);update(e);
      }})," "+id),diff(before,after).map(([label,old,next])=>$("div",{},$("small",{},label),
        $("del",{},String(old)),$("ins",{},String(next)))));
    }),
    v.sync.retained.length?$("p",{class:"small"},"已保留原文 · "+v.sync.retained.join("、")):null,
    $("div",{class:"qh-row"},count,apply),
    $("small",{class:"muted"},"仅部分采纳时请先保存勾选结果。直接发布将使用整份当前草稿。"));
}
export async function mountTeachingCards(transcript,{session,messages,api,$,button,notice,confirmAction,open}){
  const path="/projects/"+session.projectId+"/teaching";
  const slots=new Map();
  messages.forEach((m,index)=>{
    const id=m.role==="user"?m.id:m.replyToMessageId;
    if(id)slots.set(id,transcript.children[index]);
  });
  let view=await api(path),busy=false;
  async function send(change,ask){
    if(busy||!transcript.isConnected)return;
    busy=true;
    try{
      if(!await confirmAction(ask)||!transcript.isConnected)return;
      view=await api(path,"POST",{...change,revision:view.state.revision});
      if(!transcript.isConnected)return;
      notice(view.warning??"教学设计已更新",!!view.warning);
      render();
    }finally{busy=false;}
  }
  function render(){
    if(!transcript.isConnected)return;
    const atBottom=transcript.scrollHeight-transcript.scrollTop-transcript.clientHeight<80;
    for(const old of transcript.querySelectorAll(".qh-chat-card"))old.remove();
    const s=view.state,pin=s.application?.definition;
    if(pin&&(pin.id!==session.agentDefinitionId||pin.version!==session.agentDefinitionVersion))return;
    for(const n of s.nodes){
      const v=version(n),slot=slots.get(v?.sourceTurnId);
      if(!slot)continue;
      const changes=view.impacts.find(i=>i.id===n.id)?.affected??[];
      const review=s.application?.policy.objects.find(o=>o.id===v.kind)?.review&&n.reviewedVersion!==v.version;
      const command=action=>({action,id:n.id,version:v.version});
      const card=$("section",{class:"qh-chat-card"},
        $("div",{class:"qh-row"},$("span",{class:"pill blue"},n.draft?"待确认":n.stale.length?"待同步":"已发布"),
          $("strong",{},v.title+" · v"+v.version)),
        $("small",{},v.parts.length+" 个片段 · "+v.citations.length+" 条依据 · "+changes.length+" 个下游受影响"),
        $("details",{},$("summary",{},"查看内容与影响"),$("p",{},v.body),v.parts.map(p=>$("p",{},p.id+" · "+p.text)),
          changes.map(item=>{
            const child=s.nodes.find(other=>other.id===item.id);
            return $("p",{},"影响 "+(child?version(child).title:item.id)+" · "+(item.parts.join("、")||"整份复核"));
          })),
        syncSelection(n,{$,button,send}),v.issues.map(i=>$("p",{class:"banner"},i)),
        $("div",{class:"qh-row"},button("在地图中查看",()=>open(n.id),"button compact"),
          n.draft?button(review?"复核此版本":"确认并发布",()=>send(command(review?"review":"publish"),
            review?"确认已复核这份草稿？":"确认发布当前草稿并标记受影响的下游？"),"button primary compact",!!v.issues.length):null,
          n.draft?button("拒绝草稿",()=>send(command("reject"),"确认放弃当前草稿？"),"quiet"):null));
      slot.append(card);
    }
    if(atBottom)transcript.scrollTop=transcript.scrollHeight;
  }
  render();
}
