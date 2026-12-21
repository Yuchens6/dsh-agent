const statusName={pending:"待开始",active:"进行中",waiting:"待补充",failed:"执行失败",completed:"已完成",cancelled:"已取消",expired:"已过期"};
const actions={pending:["active","cancelled"],active:["waiting","completed","failed","cancelled"],waiting:["active","completed","cancelled"],failed:["active","cancelled"],expired:["cancelled"]};
const actionName={active:"开始任务",waiting:"等待补充",completed:"完成任务",failed:"标记失败",cancelled:"取消任务"};
const audit={draft:"保存草稿",publish:"发布",bind:"绑定版本",approve:"确认",reject:"退回",task:"新建任务",transition:"任务变更"};
export async function mountObjects(parent,ui){
  const {$,button,heading,api,notice,go,project,definitions,launch,confirmAction}=ui;
  heading(parent,"PROJECT WORKSPACE","项目任务中心","管理项目中的对象、引用版本和需要你处理的事项。",button("选择项目",()=>go("projects")));
  if(!project){parent.append($("div",{class:"empty"},"请先创建或选择一个个人项目。"));return;}
  const host=$("div",{class:"object-board"},"正在加载项目…");parent.append(host);
  const path="/projects/"+project.id+"/objects";
  const text=t=>$("p",{class:"small muted"},t);
  const row=(...items)=>$("div",{class:"actions"},items);
  const panel=(...items)=>$("section",{class:"panel"},items);
  const field=(label,control)=>$("label",{class:"field"},$("span",{},label),control);
  const input=(v="",type="text")=>{
    const el=type==="long"?$("textarea",{rows:4}):$("input",{type});
    el.value=v;return el;
  };
  const select=(options,value)=> {
    const el=$("select",{},options.map(([id,label])=>$("option",{value:id},label)));
    if(value!==undefined)el.value=value;
    return el;
  };
  const head=(...items)=>$("div",{class:"panel-heading"},items);
  const link=(label,onClick)=>button(label,onClick,"quiet");
  let view=await api(path),tab="objects",busy=false,definition,policy;
  const type=id=>policy.objects.find(o=>o.id===id);
  const node=id=>view.nodes.find(n=>n.id===id);
  const title=id=>node(id)?.current?.title??node(id)?.draft?.title??id;
  const version=n=>n.draft??n.current;
  function modal(label,...body){
    const el=$("dialog",{class:"dialog object-modal"},head($("h2",{},label),link("关闭",()=>el.close())),body);
    host.append(el);el.addEventListener("close",()=>el.remove(),{once:true});el.showModal();
  }
  async function send(change,question){
    if(busy||!host.isConnected)return;
    busy=true;
    try{
      if(question&&!await confirmAction(question))return;
      if(!host.isConnected)return;
      const result=await api(path,"POST",{revision:view.revision,...change});
      if(result.warning){
        notice(result.warning,true);
        const feedback=host.querySelector("dialog .form-error");
        if(feedback)feedback.textContent=result.warning;
        if(result.revision===view.revision)return;
      }
      view=result;draw();
      if(!view.warning)notice("项目已更新");
    }finally{busy=false;}
  }
  function binding(){
    const available=definitions.slice().sort((a,b)=>b.version-a.version);
    if(!available.length)return panel($("h2",{},"尚未授权通用应用"),text("请由平台管理员发布项目对象模板，再到工作流中自定义。"));
    const picker=select(available.map((d,i)=>[i,d.name+" · v"+d.version]),Math.max(0,available.findIndex(d=>d.id===ui.preferred)));
    return panel($("h2",{},"为「"+project.name+"」选择应用"),text("绑定后，本项目的对象、校验和审批使用同一发布版本。"),
      field("应用版本",picker),button("绑定应用",()=>{
        const {id,version}=available[Number(picker.value)];
        return send({action:"bind",definition:{id,version}},"确认绑定该应用版本？绑定后不能更换。");
      },"button primary"));
  }
  function fields(v){
    return type(v.kind).fields.filter(f=>v.values[f.key]!==undefined).map(f=>
      $("div",{class:"obj-value"},$("small",{},f.label),$("p",{},f.type==="boolean"?(v.values[f.key]?"是":"否"):String(v.values[f.key]))));
  }
  async function history(revision){
    const old=await api(path+"/history/"+revision);
    if(host.isConnected)modal(old.title+" · v"+old.version,fields(old),refs(old));
  }
  function refs(v){
    return v.links.map(l=>row(text(policy.relations.find(r=>r.id===l.relation)?.label),
      link(title(l.target)+" · v"+l.version+(l.field?" / "+l.field:""),()=>history(l.version))));
  }
  function edit(kind,n){
    const t=type(kind),v=n?version(n):null;
    const name=input(v?.title);
    const controls=t.fields.map(f=>[f,f.type==="boolean"?select([["","未指定"],["true","是"],["false","否"]],String(v?.values[f.key]??"")):
      input(v?.values[f.key]??"",f.type==="number"?"number":"long")]);
    const links=[];
    const sections=policy.relations.filter(r=>r.from===kind).map(r=>{
      const candidates=view.nodes.filter(a=>a.current?.kind===r.to&&a.id!==n?.id&&(!r.propagate||!a.stale.length));
      const list=$("div");
      const addLink=old=>{
        const target=select([["","选择已发布对象"],...candidates.map(a=>[a.id,a.current.title+" · v"+a.current.version])],old?.target);
        const anchor=select([]);
        const update=()=>{
          const item=node(target.value)?.current;
          anchor.replaceChildren($("option",{value:""},"整个对象"),...type(r.to).fields.filter(f=>item?.values[f.key]!==undefined).map(f=>$("option",{value:f.key},f.label)));
        };
        target.onchange=update;update();if(old?.field)anchor.value=old.field;
        const pair={target,anchor,r};links.push(pair);
        const group=$("div",{class:"obj-link"},target,anchor,link("移除",()=>{links.splice(links.indexOf(pair),1);group.remove();}));
        list.append(group);
      };
      const prior=v?.links.filter(l=>l.relation===r.id)??[];
      prior.forEach(addLink);
      for(let i=prior.length;i<r.minimum;i++)addLink();
      return $("div",{class:"app-field"},$("strong",{},r.label+" · "+type(r.to).label),
        text("选择 "+r.minimum+"–"+r.maximum+" 条，保存时使用所选对象当前发布的版本。"),
        candidates.length?list:text("暂无可用上游，请先发布或同步。"),!candidates.length&&prior.length?list:null,
        candidates.length?link("+ 添加引用",()=>addLink()):null);
    });
    modal((n?"编辑":"新建")+" · "+t.label,field("对象标题",name),
      controls.map(([f,c])=>field(f.label+(f.required?" *":""),c)),sections,
      $("p",{class:"form-error",role:"alert"}),button("保存草稿",()=>{
        const values={};
        for(const [f,c] of controls)if(c.value.trim())values[f.key]=f.type==="number"?Number(c.value):f.type==="boolean"?c.value==="true":c.value.trim();
        if(!name.value.trim()||links.some(l=>!l.target.value)||controls.some(([f,c])=>f.required&&!c.value.trim())){
          host.querySelector(".form-error").textContent="请填写标题、必填字段及引用对象。";return;
        }
        const draft={kind,title:name.value.trim(),values,links:links.map(({target,anchor,r})=>({
          relation:r.id,target:target.value,version:node(target.value).current.version,...(anchor.value?{field:anchor.value}:{})}))};
        return send({action:"draft",id:n?.id,draft});
      },"button primary"));
  }
  function card(n){
    const v=version(n),t=type(v.kind),stage=t.approvals[n.approved.length];
    const incoming=view.nodes.filter(a=>a.current?.links.some(l=>l.target===n.id));
    const act=action=>send({action,id:n.id,version:v.version},action==="publish"?"发布该版本并标记需要同步的下游对象？":action==="reject"?"确认丢弃此草稿？":"确认完成「"+stage+"」？");
    return panel(head($("h3",{},v.title),$("span",{class:"pill blue"},t.label+" · v"+v.version)),
      text(n.draft?(stage?"待确认 · "+stage:"待发布"):"已发布"),
      n.stale.length?$("p",{class:"banner"},"待同步 · "+n.stale.map(title).join("、")):null,
      v.warnings.map(w=>text("提示 · "+w)),v.blocks.map(w=>$("p",{class:"banner"},w)),
      $("details",{class:"obj-details"},$("summary",{},"字段与引用 · "+v.links.length),fields(v),refs(v),
        incoming.length?text("被引用于 "+incoming.map(a=>a.current.title).join("、")):null,
        n.current&&n.draft?link("对照已发布内容",()=>history(n.current.version)):null),
      row(button(n.stale.length?"更新引用":"编辑对象",()=>edit(v.kind,n),"button compact"),
        link("关联任务",()=>taskForm(n.id)),n.draft?link("丢弃草稿",()=>act("reject")):null,
        n.draft?button(stage?"确认 · "+stage:"发布对象",()=>act(stage?"approve":"publish"),"button primary compact",!!v.blocks.length):null));
  }
  function taskForm(id){
    const label=input(),details=input("","long"),priority=select([["normal","普通"],["high","高"]]),due=input("","datetime-local");
    const target=select([["","不限对象"],...view.nodes.map(n=>[n.id,version(n).title])],id??"");
    modal("创建任务",field("任务名称",label),field("任务说明",details),field("仅允许修改指定对象",target),
      field("优先级",priority),field("截止时间（本地时间）",due),$("p",{class:"form-error",role:"alert"}),
      button("保存任务",()=>{
        if(!label.value.trim()){host.querySelector(".form-error").textContent="请填写任务名称";return;}
        return send({action:"task",title:label.value,details:details.value||undefined,priority:priority.value,
          due:due.value?new Date(due.value).toISOString():undefined,objectId:target.value||undefined});
      },"button primary"));
  }
  function task(t){
    return panel(head($("h3",{},t.title),$("span",{class:"pill blue"},(t.priority==="high"?"高优先 · ":"")+statusName[t.status])),
      text([t.objectId?title(t.objectId):"项目范围",t.due?new Date(t.due).toLocaleString()+" 截止":""].filter(Boolean).join(" · ")),
      t.details?$("p",{},t.details):null,t.note?text(t.note):null,
      row(t.status==="active"?button("发起对话",()=>launch(definition,t.id,[t.title,t.details].filter(Boolean).join("\n")),"button primary compact",!definition):null,
        (actions[t.status]??[]).map(status=>button(status==="active"&&t.status!=="pending"?"恢复任务":actionName[status],()=>{
          const change={action:"transition",id:t.id,status};
          if(["failed","waiting"].includes(status)){
            const note=input("","long");
            return modal(actionName[status],field("原因或待补充内容",note),button("保存状态",()=>send({...change,note:note.value||undefined})));
          }
          return send(change,["completed","cancelled"].includes(status)?"结束后将停止该任务的新对象操作，是否继续？":undefined);
        },"button compact"))));
  }
  function draw(){
    if(!view.binding){host.replaceChildren(binding());return;}
    const ref=view.binding.definition;
    policy=view.binding.policy;
    definition=definitions.find(d=>d.id===ref.id&&d.version===ref.version);
    const reviews=view.nodes.filter(n=>n.draft),sync=view.nodes.filter(n=>n.stale.length);
    const tasks=view.tasks.slice().sort((a,b)=>Number(b.priority==="high")-Number(a.priority==="high")||b.updatedAt.localeCompare(a.updatedAt));
    const categories={objects:["全部对象",view.nodes],review:["待确认",reviews],sync:["待同步",sync],tasks:["任务",tasks],history:["历史",view.history]};
    const picker=select(policy.objects.map(o=>[o.id,o.label]));
    const items=categories[tab][1];
    host.replaceChildren(panel(head($("strong",{},(definition?.name??ref.id)+" · v"+ref.version),
      link("刷新",async()=>{view=await api(path);draw();})),
      text("项目修订 "+view.revision+(definition?"":" · 当前版本不可运行")),
      row(Object.entries(categories).map(([id,[label,list]])=>button(label+" "+list.length,()=>{tab=id;draw();},tab===id?"button primary compact":"button compact")))),
      tab==="objects"?row(picker,button("新建对象",()=>edit(picker.value),"button primary")):
      tab==="tasks"?row(button("创建任务",()=>taskForm(),"button primary"),text("任务状态由你维护，可跨会话继续。")):"",
      !items.length?$("div",{class:"empty"},"暂无"+categories[tab][0]):tab==="history"?panel(...items.map(h=>{
        const label="v"+h.revision+" · "+audit[h.action]+" · "+h.summary+" · "+new Date(h.at).toLocaleString();
        return h.action==="draft"?link(label,()=>history(h.revision)):text(label);
      })):$("div",{class:"obj-grid"},items.map(tab==="tasks"?task:card)));
  }
  draw();
}
