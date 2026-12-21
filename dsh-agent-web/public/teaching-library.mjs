const layers={teacher:"个人默认",subject:"学科",term:"学期",course:"课程",project:"本项目",unit:"本单元",class:"班级",task:"本次任务"};
const ref=({id,version})=>({id,version});
const required=(control,label)=>{
  const value=control.value.trim();
  if(!value)throw Error("请填写"+label);
  return value;
};

export function teachingLibrary({$,button,input,box,select,row,small,submit,api,path,go,nameOf,view,project,ui}){
  const {state:s,resources:r}=view;
  const cls=id=>s.classes.find(c=>c.id===id);
  const taskName=t=>(t.lesson?"第 "+t.lesson+" 课":"单元")+" · "+(cls(t.classroomId)?.name??"通用")+" · "+t.minutes+" 分钟";
  const label=p=>layers[p.layer]+(p.term?" · "+p.term:p.classroomId?" · "+cls(p.classroomId)?.name:"");
  const entry=(...items)=>$("div",{class:"qh-entry"},...items);
  const fold=(title,...items)=>$("details",{},$("summary",{},title),...items);
  const check=()=> $("input",{type:"checkbox"});
  const assetName=a=>a.title+" · "+nameOf(a.kind)+" v"+a.version;
  const active=r.assets.filter(a=>!a.archived);
  function profile(){
    const layer=select(Object.entries(layers).filter(([k])=>k!=="task"));
    const classroom=select(s.classes.map(c=>[c.id,c.name+" · "+c.term]));
    const term=input(),extra=$("div"),key=input(),value=input(),expires=input();
    expires.type="date";
    layer.onchange=()=>extra.replaceChildren(...(layer.value==="class"?[box("适用班级",classroom)]:
      layer.value==="term"?[box("适用学期",term)]:[small(({teacher:"本人所有备课项目",subject:s.scope.subject,
        course:[s.scope.subject,s.scope.edition,s.scope.grade,s.scope.volume].join(" · "),project:project.name,unit:s.scope.unit})[layer.value])]));
    layer.onchange();
    const expiry=control=>control.value?new Date(control.value+"T23:59:59.999").toISOString():undefined;
    return $("div",{class:"qh-detail"},
      small("同名条件按个人、学科、学期、课程、项目、单元、班级、本次任务依次覆盖。仅本人可见。"),
      r.enabled?$("div",{class:"qh-detail"},row(box("适用范围",layer),extra),row(box("偏好名称",key),box("偏好内容",value),box("有效至（可选）",expires)),
        row(button("保存偏好",()=>submit({action:"preference",layer:layer.value,key:required(key,"偏好名称"),value:required(value,"偏好内容"),
          term:layer.value==="term"?required(term,"学期"):undefined,classroomId:layer.value==="class"?required(classroom,"班级"):undefined,
          expiresAt:expiry(expires)}),"button primary"))):
        row(small("个人记忆已关闭，已保存偏好暂停使用。"),button("管理个人记忆",()=>go("memories"))),
      r.preferences.map(p=>{
        const text=input(p.value),date=input();date.type="date";
        if(p.expiresAt){
          const d=new Date(p.expiresAt);
          date.value=new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,10);
        }
        return entry(row($("strong",{},p.key),small(label(p)+" · v"+p.version+
          (p.expiresAt?(Date.parse(p.expiresAt)<=Date.now()?" · 已过期":" · 至 "+date.value):""))),$("p",{},p.value),
          row(r.enabled?fold("修改偏好",box("偏好内容",text),box("有效至",date),
            button("保存修改",()=>submit({action:"preference",previous:ref(p),layer:p.layer,term:p.term,classroomId:p.classroomId,
              key:p.key,value:required(text,"偏好内容"),expiresAt:expiry(date)}))):null,
          button("删除偏好",()=>submit({action:"forgetPreference",...ref(p)},"删除此偏好？已生成的历史内容会保留。"),"quiet")));
      }),
      s.classes.map(c=>{
        const name=input(c.name),term=input(c.term),profile=input(c.profile,true);
        return fold("班级学情 · "+c.name+" · "+c.term,row(box("班级",name),box("学期",term)),box("学情",profile),
          button("更新学情",()=>submit({action:"updateClass",id:c.id,name:required(name,"班级"),term:required(term,"学期"),profile:required(profile,"学情")})));
      }));
  }
  function save(v){
    const title=input(v.title),tags=input(),part=select([["","整份产物"],...v.parts.map(p=>[p.id,p.id+" · "+p.text.slice(0,32)])]);
    const target=select([]);
    part.onchange=()=>{
      const sources=active.filter(a=>a.source.workspaceId===project.workspaceId && a.source.id===v.id &&
        (a.source.partId??"")===part.value && a.source.version<v.version);
      target.replaceChildren(...[["","新建资产"],...sources.map(a=>[a.id,"更新 "+assetName(a)])].map(([value,t])=>$("option",{value},t)));
    };
    part.onchange();
    return fold("保存为教学资产",row(box("保存内容",part),box("保存方式",target)),row(box("资产名称",title),box("标签（逗号分隔）",tags)),
      small("保留所选正文和片段。请检查其中是否含个人信息或班级信息。引用、学情档案和记忆记录不随资产保存。"),
      button("确认入库",()=>submit({action:"saveAsset",source:ref(v),partId:part.value||undefined,title:required(title,"资产名称"),
        tags:tags.value.split(/[,，]/).map(t=>t.trim()).filter(Boolean),previous:target.value?ref(active.find(a=>a.id===target.value)):undefined},
        "确认保存到本人的跨项目教学资产库？")));
  }
  function reuse(asset){
    const options=s.tasks.filter(t=>!t.closed && (asset.content.kind==="unit"?!t.lesson:!!t.lesson));
    if(!options.length)return small("请先添加相应范围的备课任务。");
    const task=select(options.map(t=>[t.id,taskName(t)+" · "+(t.constraints??t.id.slice(0,6))]));
    const citations=$("div",{class:"qh-detail"});
    task.onchange=()=>{
      const t=options.find(t=>t.id===task.value);
      const sources=s.evidence.filter(e=>!t.lesson||!e.lesson||e.lesson===t.lesson);
      citations.replaceChildren(...sources.map(e=>$("label",{class:"qh-choice"},$("input",{type:"checkbox",value:e.id}),
        e.documentId+" · "+e.page+" · "+e.quote.slice(0,100))));
    };
    task.onchange();
    return $("div",{class:"qh-detail"},box("目标任务",task),small("重新选择已核验的依据。若时长、目标或依赖不匹配，可在新任务中选择此资产辅助备课。"),
      citations,row(button("复用为草稿",()=>{
        const ids=[...citations.querySelectorAll("input:checked")].map(c=>c.value);
        if(!ids.length)throw Error("请选择至少一条核验资料");
        return submit({action:"reuseAsset",asset:ref(asset.info),taskId:task.value,citations:ids},"确认使用所选版本和目标项目资料创建新草稿？");
      },"button primary")));
  }
  function library(){
    const query=input(ui.query??""),filter=select([["all","在用"],["favorite","收藏"],["archived","已归档"]]);
    filter.value=ui.filter??"all";
    const list=$("div",{class:"qh-detail"});
    query.oninput=filter.onchange=()=>{
      ui.query=query.value;ui.filter=filter.value;
      const items=r.assets.filter(a=>a.archived===(ui.filter==="archived") && (ui.filter!=="favorite"||a.favorite) &&
        [a.title,nameOf(a.kind),...a.tags].join(" ").toLowerCase().includes(ui.query.trim().toLowerCase()));
      list.replaceChildren(...items.map(a=>{
        const preview=$("div",{class:"qh-detail"}),versions=select(Array.from({length:a.version},(_,i)=>[a.version-i,"v"+(a.version-i)]));
        const update=change=>submit({action:"assetState",...ref(a),...change});
        versions.onchange=()=>preview.replaceChildren();
        return entry(row($("strong",{},assetName(a)),small(a.tags.join(" · "))),
          row(box("版本",versions),button("预览与复用",async()=>{
            const v=versions.value;
            const asset=await api(path+"/assets/"+a.id+"/versions/"+v);
            if(versions.value!==v)return;
            const {info,content}=asset;
            preview.replaceChildren($("strong",{},assetName(info)),small("来源 "+info.source.id+" @"+info.source.version+
              (info.source.partId?" · 片段 "+info.source.partId:"")+" · "+new Date(info.createdAt).toLocaleDateString()),
              $("p",{class:"qh-content"},content.body),...(content.lessons??[]).map((l,i)=>small((i+1)+" · "+l)),
              ...content.parts.map(p=>small([p.id,p.text,p.answer,p.explanation].filter(Boolean).join(" · "))),
              ...(info.archived?[]:[reuse(asset)]));
          }),button(a.favorite?"取消收藏":"收藏",()=>update({favorite:!a.favorite}),"quiet"),
          button(a.archived?"恢复":"归档",()=>update({archived:!a.archived}),"quiet")),preview);
      }));
      if(!items.length)list.append(small("暂无匹配资产。打开已发布产物，选择「保存为教学资产」。"));
    };
    query.oninput();
    return $("div",{class:"qh-detail"},row(box("查找名称、类型或标签",query),box("资产状态",filter)),list);
  }
  function parallel(){
    const common=kind=>s.nodes.filter(n=>n.current?.kind===kind && n.id.endsWith(":default") && !n.draft && !n.stale.length).map(n=>n.current);
    const plans=common("plan");
    if(!plans.length || !s.classes.length)return small("先添加班级并发布通用教案。已有班级教案将保留。");
    const plan=select(plans.map(v=>[v.id,"第 "+v.id.split(":")[1]+" 课 · "+v.title+" v"+v.version]));
    const targets=$("div",{class:"qh-detail"});
    plan.onchange=()=>{
      const v=plans.find(p=>p.id===plan.value),lesson=v.id.split(":")[1];
      const exercise=common("exercise").find(e=>e.id==="exercise:"+lesson+":default");
      const share=check();
      const choices=s.classes.map(c=>{
        const pick=check(),standard=input();
        const exists=s.nodes.some(n=>n.id==="plan:"+lesson+":"+c.id);
        pick.disabled=exists;standard.disabled=true;
        pick.onchange=()=>standard.disabled=!pick.checked;
        return {c,pick,standard,item:row($("label",{class:"qh-choice"},pick,c.name+" · "+c.term),
          exists?small("已有教案，保留原版本"):box("达标要求",standard))};
      });
      targets.replaceChildren(small("沿用教案内容和锁定片段，按班级创建独立草稿，达标要求仅在对应任务生效。"),
        exercise?$("label",{class:"qh-choice"},share,"共享练习 · "+exercise.title+" v"+exercise.version):small("暂无可共享的通用练习"),
        ...choices.map(c=>c.item),row(button("生成平行班草稿",()=>{
          const selected=choices.filter(c=>c.pick.checked);
          if(!selected.length)throw Error("请选择需要补充教案的班级");
          const targets=selected.map(({c,standard})=>({classroomId:c.id,standard:required(standard,c.name+"的达标要求")}));
          return submit({action:"derive",plan:ref(v),exercise:share.checked?ref(exercise):undefined,targets},
            "为 "+selected.map(v=>v.c.name).join("、")+" 创建独立教案草稿？");
        },"button primary")));
    };
    plan.onchange();
    return $("div",{class:"qh-detail"},box("通用教案",plan),targets);
  }
  function panel(){
    const tabs=[["profile","教师画像",profile],["assets","教学资产库",library],["parallel","平行班派生",parallel]];
    const body=$("div"),head=row();
    function open(id){
      ui.tab=ui.tab===id?null:id;
      head.replaceChildren(...tabs.map(([key,label])=>button(label,()=>open(key),key===ui.tab?"button primary compact":"button compact")));
      body.replaceChildren(...tabs.filter(([key])=>key===ui.tab).map(([, ,render])=>render()));
      body.hidden=!ui.tab;
    }
    const initial=ui.tab;ui.tab=null;open(initial);
    return $("section",{class:"panel qh-library"},head,body);
  }
  function taskOptions(){
    const term=input(),asset=select([["","不使用"],...active.map(a=>[a.id,assetName(a)])]),overrides=input("",true);
    overrides.placeholder="每行一项，例如 课堂节奏=先示范再练习";
    return {element:fold("按学期、资产或临时条件备课",row(box("学期（选班后使用班级学期）",term),box("参考教学资产",asset)),
      box("本次条件（名称=内容）",overrides)),read:classId=>({
        term:!classId?term.value.trim()||undefined:undefined,asset:asset.value?ref(active.find(a=>a.id===asset.value)):undefined,
        overrides:overrides.value.split(/\r?\n/).filter(line=>line.trim()).map(line=>{
          const i=line.search(/[=＝]/);
          if(i<1||!line.slice(i+1).trim())throw Error("请按 名称=内容 填写本次条件");
          return {key:line.slice(0,i).trim(),value:line.slice(i+1).trim()};
        })
      })};
  }
  function taskInfo(t){
    const items=r.conditions.find(c=>c.taskId===t.id)?.items??[];
    const conflicts=items.filter(i=>i.courseConflict);
    const decisions=conflicts.map(i=>({i,choice:select([["","请选择"],["class","班级 · "+i.value],["course","课程 · "+i.courseConflict]])}));
    const shared=t.sharedExercise,n=shared && s.nodes.find(n=>n.id===shared.id);
    const latest=n?.current,independent=s.nodes.some(n=>n.id==="exercise:"+t.lesson+":"+t.classroomId);
    const asset=t.asset && r.assets.find(a=>a.id===t.asset.id);
    return $("div",{class:"qh-detail"},
      t.derivedFrom?small("派生自通用教案 v"+t.derivedFrom.version+" · 达标要求 "+t.standard):null,
      asset?small("参考资产 · "+asset.title+" v"+t.asset.version+(asset.archived?"（已归档，停止提供）":"")):null,
      shared?row(small("共用练习 v"+shared.version),independent?small("独立草稿待确认"):!latest||n.draft||n.stale.length?small("通用练习待确认或待同步"):
        latest.version!==shared.version?button("更新至 v"+latest.version,()=>submit({action:"refreshExercise",taskId:t.id,exercise:ref(latest)},"确认更新本班的共用练习？")):
        button("拆为本班练习",()=>submit({action:"forkExercise",taskId:t.id,exercise:shared},"创建独立草稿？正式发布后解除共享。"))):null,
      decisions.length?entry($("strong",{},"请确认班级和课程中不一致的要求"),
        decisions.map(({i,choice})=>box(i.key,choice)),row(button("仅本次采用",()=>{
          const overrides=decisions.map(({i,choice})=>({key:i.key,value:required(choice,i.key+"的选择")==="course"?i.courseConflict:i.value}));
          return submit({action:"taskConditions",taskId:t.id,overrides:[...(t.overrides??[]),...overrides]});
        }))):null,
      t.overrides?.length?button("清除本次覆盖",()=>submit({action:"taskConditions",taskId:t.id,overrides:[]},"恢复默认条件？"),"quiet"):null,
      items.length?fold("本次备课条件 · "+items.length,small("各步骤仅能读取角色和记忆策略允许的内容。"),
        items.map(i=>entry($("strong",{},i.key+" · "+i.value),small(layers[i.layer]+(i.overridden.length?"，覆盖 "+i.overridden.map(k=>layers[k]).join("、"):""))))):null);
  }
  return {panel,save,taskOptions,taskInfo};
}
