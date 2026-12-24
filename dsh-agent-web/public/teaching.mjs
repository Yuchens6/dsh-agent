import {approvals,activeApproval,blockingIssues} from "./teaching-approvals.mjs";
import {reviewDesk} from "./teaching-review.mjs";
import {teachingLibrary} from "./teaching-library.mjs";
import {mapPanel} from "./teaching-map.mjs";
import {syncSelection} from "./teaching-cards.mjs";
const types={unit:"单元契约",lesson:"课时契约",plan:"教案",exercise:"练习",report:"质量报告",deck:"课件页结构",assessment:"单元评价"};
const fields={subject:"学科",edition:"教材版本",grade:"年级",volume:"册次",unit:"单元"};
export async function mountTeaching(parent,{ $,button,heading,api,notice,confirmAction,go,launch,project,definitions,preferred,focus }) {
  heading(parent,"QINGHE","青禾备课","每个个人项目管理一个单元。先核验教材，再开始单元和课时任务。",
    button("选择项目",()=>go("projects")));
  if(!project){parent.append($("p",{class:"banner"},"请先在个人项目中创建或选择一个项目，再进入青禾备课。"));return;}
  const path="/projects/"+project.id+"/teaching";
  const host=$("div",{class:"qh"},"正在加载教学设计…");parent.append(host);
  let view=await api(path),busy=false,mode=focus?'map':'tree';
  const ui={};
  let library,desk;
  const choices=definitions.slice().sort((a,b)=>Number(!!b.application)-Number(!!a.application)||b.version-a.version);
  let definition=choices.find(d=>d.id===preferred)??choices[0];
  const rule=kind=>view.state.application?.policy.objects.find(o=>o.id===kind);
  const nameOf=kind=>rule(kind)?.label??types[kind]??kind;
  const defaultMinutes=()=>view.state.application?.policy.defaultMinutes??45;
  const row=(...items)=>$("div",{class:"qh-row"},items);
  const small=text=>$("p",{class:"small muted"},text);
  const group=(name,...children)=>$("section",{class:"panel"},$("h2",{},name),children);
  const box=(name,control)=>$("label",{class:"field"},$("span",{},name),control);
  function input(value="",multi=false){
    const element=$(multi?"textarea":"input",multi?{rows:4}:{});
    element.value=value;
    return element;
  }
  function select(options){return $("select",{},options.map(([value,title])=>$("option",{value},title)));}
  async function submit(change,ask){
    if(busy || !host.isConnected) return;
    busy=true;
    try{
      if(ask && !await confirmAction(ask)) return;
      if(!host.isConnected) return;
      const pin=!view.state.scope && definition?.application && ["verify","scope"].includes(change.action)
        ? {definition:{id:definition.id,version:definition.version}}:{};
      const next=await api(path,"POST",{...change,...pin,revision:view.state.revision});
      if(next.warning){
        notice(next.warning,true);
        if(next.state.revision!==view.state.revision){view=next;draw();}
        return;
      }
      view=next;draw();notice("备课内容已更新");return next;
    } finally{busy=false;}
  }
  function materials(s){
    const controls=Object.entries(fields).map(([k,title])=>[k,title,input(s.scope?.[k] ?? "")]);
    const doc=input(),version=input(),page=input(),quote=input("",true),lesson=input();
    const upload=$("input",{type:"file",accept:".json,application/json"});
    const preview=$("div",{class:"qh-entry"});
    const readBatch=async()=>{
      const file=upload.files[0]; if(!file) throw Error("请先选择 JSON 文件");
      const data=JSON.parse(await file.text());
      if(!data?.scope || !Array.isArray(data.evidence) || !data.evidence.length) throw Error("文件需包含 scope 和 evidence");
      preview.replaceChildren(small(Object.values(data.scope).join(" · ")),...data.evidence.map(e=>
        $("div",{},$("strong",{},e.documentId+" · "+e.version+" · "+e.page),$("p",{},e.quote))),
        button("核验并导入本批",()=>submit({action:"verify",scope:data.scope,evidence:data.evidence},
          "确认所有片段与指定教材一致？范围不符将整批拒绝。"),"button primary"));
    };
    const pane=group("教材与依据",s.scope?small(Object.values(s.scope).join(" · ")):row(controls.map(([,t,c])=>box(t,c))),
      !s.scope?button("仅绑定范围，稍后接入资料",()=>{
        const scope=Object.fromEntries(controls.map(([k,,c])=>[k,c.value.trim()]));
        if(Object.values(scope).some(v=>!v))throw Error("请先填写完整的教材范围");
        return submit({action:"scope",scope},"确认绑定此单元？没有核验资料时可进行查询，无法提交教学草稿。");
      }):null,
      s.scope&&!s.evidence.length?small("已绑定范围。可通过资料依据步骤查询已授权的知识源，核验原文后再开始生成。"):null,
      $("details",{open:!s.scope},$("summary",{},"添加核验资料"),
        row(box("文档名称或编号",doc),box("资料版本",version),box("页码 / 段落",page),box("课时编号（空为单元共用）",lesson)),
        box("原文摘录",quote),
        button("确认资料与范围",()=>{
          const scope=s.scope??Object.fromEntries(controls.map(([k,,c])=>[k,c.value.trim()]));
          if([...Object.values(scope),doc.value,version.value,page.value,quote.value].some(v=>!v.trim())) throw Error("请填写完整的教材范围、版本、位置和原文");
          return submit({action:"verify",scope,evidence:[{scope,documentId:doc.value,version:version.value,page:page.value,quote:quote.value,
            ...(lesson.value?{lesson:Number(lesson.value)}:{})}]},"确认原文、教材范围和位置准确？项目将绑定该单元。");
        },"button primary")),
      $("details",{},$("summary",{},"批量核验结构化教材"),box("单元证据 JSON",upload),button("预览本批",readBatch),preview),
      s.evidence.map(e=>$("details",{},$("summary",{},e.documentId+" · "+e.version+" · "+e.page+" · "+(e.lesson?"第 "+e.lesson+" 课":"共用")),
        $("p",{},e.quote),small(e.id))));
    return pane;
  }
  function tasks(s){
    const options=library?.taskOptions();
    const name=input(),term=input(),profile=input("",true),minutes=input(defaultMinutes()),constraints=input("",true);
    const unit=s.nodes.find(n=>n.id==="unit")?.current;
    const lesson=select([["","单元规划"],...(unit?.lessons??[]).map((name,i)=>[i+1,"第 "+(i+1)+" 课 · "+name])]);
    const cls=select([["","通用（契约）"],...s.classes.map(c=>[c.id,c.name+" · "+c.term])]);
    const label=t=>(t.lesson?"第 "+t.lesson+" 课":"单元")+" · "+(s.classes.find(c=>c.id===t.classroomId)?.name??"通用")+" · "+t.minutes+" 分钟";
    return group("备课任务",!definition?small("尚未发布青禾助手。请由管理员发布后刷新。"):null,
      $("details",{},$("summary",{},"添加班级学情"),row(box("班级",name),box("学期",term)),box("学情与支架建议",profile),
        button("保存班级画像",()=>submit({action:"class",name:name.value,term:term.value,profile:profile.value})),
        s.classes.map(c=>small(c.term+" · "+c.name+" · "+c.profile))),
      small("单元发布后，先用通用任务确认课时契约，再按班级生成教案和练习。"),
      row(box("备课范围",lesson),box("授课对象",cls),box("分钟",minutes)),
      box("本次要求（不写入长期记忆）",constraints),
      options?.element,
      button("创建任务",()=>submit({action:"task",...options?.read(cls.value),lesson:Number(lesson.value)||null,classroomId:cls.value||null,
        minutes:Number(minutes.value),constraints:constraints.value.trim()||undefined}),"button primary"),
      s.tasks.filter(t=>!t.closed).reverse().map(t=>$("div",{class:"qh-entry"},
        $("strong",{},label(t)),small(t.constraints??"未指定临时要求"),library?.taskInfo(t),row(
          activeApproval(s,t.id)?button("查看审批待办",()=>host.querySelector(".qh-approvals")?.scrollIntoView(),"button compact"):button("开始备课",()=>launch(definition,t.id),"button compact",!definition),
          button("结束任务",()=>submit({action:"close",taskId:t.id},"结束后该任务的对话将无法继续调用教学工具，已保存的版本保留。"),"quiet",!!activeApproval(s,t.id))))));
  }
  function editor(v,card){
    const citations=desk?.citations(v);
    const title=input(v.title),body=input(v.body,true),lessons=input(v.lessons?.join("\n")??"",true);
    const fields=(rule(v.kind)?.fields??[]).map(f=>{
      const value=v.values?.[f.key]??"";
      const control=f.type==="boolean"?select([["","未指定"],["true","是"],["false","否"]]):input(value);
      control.value=String(value);
      if(f.type==="number"){control.type="number";control.step="any";}
      return {f,control};
    });
    function values(){
      const data={};
      for(const {f,control} of fields){
        const raw=control.value.trim();
        if(!raw){if(f.required)throw Error("请填写"+f.label);continue;}
        data[f.key]=f.type==="number"?Number(raw):f.type==="boolean"?raw==="true":raw;
      }
      return data;
    }
    const items=v.parts.map(p=>({p,content:input(p.text,true),lock:$("input",{type:"checkbox",checked:v.locked.includes(p.id)}),
      goals:input(p.goals.join(",")),minutes:input(p.minutes??""),answer:input(p.answer??""),explanation:input(p.explanation??"")}));
    const panel=$("div",{class:"qh-edit"},box("标题",title),box("正文",body),v.lessons?box("课时安排，每行一个",lessons):null,
      citations?.element,
      fields.map(({f,control})=>box(f.label+(f.required?" *":""),control)),
      items.map(({p,content,lock,goals,minutes,answer,explanation})=>$("div",{class:"qh-entry"},box(p.id,content),
        row(v.kind!=="unit"?box("关联目标，用逗号分隔",goals):null,p.minutes?box("分钟",minutes):null,
          $("label",{},lock," 锁定片段")),p.answer?row(box("答案",answer),box("解析",explanation)):null)),
      row(button("取消",()=>panel.remove()),button("保存草稿",()=>submit({action:"draft",taskId:v.taskId,
        locked:items.filter(i=>i.lock.checked).map(i=>i.p.id),
        draft:{kind:v.kind,...(fields.length?{values:values()}:{}),title:title.value,body:body.value,citations:citations?.read()??v.citations,memories:v.memories,
          lessons:v.lessons?lessons.value.split("\n").map(t=>t.trim()).filter(Boolean):undefined,
          parts:items.map(({p,content,goals,minutes,answer,explanation})=>({...p,text:content.value,
            goals:goals.value.split(/[,，]/).map(t=>t.trim()).filter(Boolean),
            ...(p.minutes?{minutes:Number(minutes.value)}:{}),...(p.answer?{answer:answer.value,explanation:explanation.value}:{})}))}
      }),"button primary")));
    card.querySelector(".qh-edit")?.remove();card.append(panel);
  }
  async function discuss(n,sync=false){
    const v=n.draft??n.current;
    let task=view.state.tasks.find(t=>t.id===v.taskId);
    if(task.closed){
      const next=await submit({action:"task",classroomId:task.classroomId,lesson:task.lesson,minutes:task.minutes},
        "原任务已结束，是否按相同班级、课时和时长创建新任务？原临时要求不会带入。");
      if(!next)return;
      task=next.state.tasks.at(-1);
    }
    const target=nameOf(v.kind)+"「"+v.title+"」("+v.id+" @"+v.version+")";
    return launch(definition,task.id,sync?
      "先读取 context，核对最新上游版本，仅为 "+target+" 提交 sync 局部同步建议。patch 包含 id、当前发布 version、完整的待修改 parts。保留其他内容和锁定片段，不要发布。":
      "请围绕 "+target+" 核对依据、上下游关系及需要调整的内容，先给出建议。");
  }
  function artifact(n,s){
    const v=n.draft??n.current,t=s.tasks.find(t=>t.id===v.taskId);
    const affected=view.impacts.find(i=>i.id===n.id)?.affected??[];
    const describe=v=>$("div",{},$("p",{class:"qh-content"},v.body),
      (rule(v.kind)?.fields??[]).filter(f=>v.values?.[f.key]!==undefined).map(f=>small(f.label+" · "+(f.type==="boolean"?(v.values[f.key]?"是":"否"):v.values[f.key]))),
      v.lessons?.map((title,i)=>small("第 "+(i+1)+" 课 · "+title))??[],
      v.parts.map(p=>$("div",{class:"qh-entry"},$("strong",{},p.id+(p.minutes?" · "+p.minutes+" 分钟":"")+(v.locked.includes(p.id)?" · 已锁定":"")),
        $("p",{},p.text),p.answer?small([p.difficulty,p.answer,p.explanation,...p.knowledge].join(" · ")):null,
        small([p.goals.join(" / "),p.activity].filter(Boolean).join(" · ")))),
      small("依赖版本 "+v.inputs.map(i=>i.id+" @"+i.version).join("、")),
      v.citations.map(id=>{const e=s.evidence.find(e=>e.id===id);return e?small(e.documentId+" · "+e.version+" · "+e.page+" · "+e.quote):null;}),
      v.adoptedAsset?small("参考资产 "+v.adoptedAsset.id+" v"+v.adoptedAsset.version):null,
      v.copiedFrom?small("派生来源 "+v.copiedFrom.id+" v"+v.copiedFrom.version):null,
      v.profileInputs?.map(p=>small("可用偏好 "+p.id+" v"+p.version)),
      v.memories.map(m=>small("使用记忆 "+m.id+" @"+m.version+" · "+m.purpose)),v.sourceTurnId?small("来源消息 "+v.sourceTurnId):null);
    const card=$("article",{class:"qh-entry"},$("h3",{},nameOf(v.kind)+" · "+v.title),
      small((n.draft?"待确认":"已发布")+" · v"+v.version+" · "+(t.lesson?"第 "+t.lesson+" 课":"单元")+" · "+(s.classes.find(c=>c.id===t.classroomId)?.name??"通用")),
      n.stale.length?$("p",{class:"banner"},"待同步 · "+n.stale.map(i=>i.id+" @"+i.version).join("、")):null,
      desk?.finding(v),
      blockingIssues(s,v).map(f=>$("p",{class:"banner"},"待处理 · 原版本 v"+f.version+" · "+f.note)),
      syncSelection(n,{$,button,send:submit}),
      n.stale.flatMap(i=>i.parts??[]).length?small("受影响片段 · "+[...new Set(n.stale.flatMap(i=>i.parts??[]))].join("、")):null,
      v.warnings?.map(w=>small("提示 · "+w))??[],
      v.issues.map(issue=>$("p",{class:"banner"},issue)),
      affected.length?$("p",{class:"banner"},"发布将影响 "+affected.map(a=>{
        const child=s.nodes.find(n=>n.id===a.id);
        return (child.current??child.draft).title+(a.parts.length?"（"+a.parts.join(" / ")+"）":"（整份复核）");
      }).join("、")):null,
      $("details",{},$("summary",{},"查看正文与依据"),describe(v)),
      n.draft && n.current?$("details",{},$("summary",{},"对照已发布版本"),describe(n.current)):null,
      !n.draft && !n.stale.length ? library?.save(v):null,
      n.draft && v.kind==="exercise" ? s.tasks.filter(t=>t.sharedExercise?.id===v.id).map(t=>
        small("共用班级 · "+s.classes.find(c=>c.id===t.classroomId)?.name+" · 保留 v"+t.sharedExercise.version+" 直至手动更新")):null,
      row(button("编辑",()=>editor(v,card),"button compact",t.closed),
        n.stale.length && !n.draft ? button("生成同步建议",()=>discuss(n,true),"button compact",!definition):null,
        n.draft && rule(v.kind)?.review && n.reviewedVersion!==v.version?
          button("复核此版本",()=>submit({action:"review",id:v.id,version:v.version},"确认已复核此草稿？编辑后需要重新复核。"),"button compact",!!v.issues.length):
        n.draft?button("确认并发布",()=>submit({action:"publish",id:v.id,version:v.version},"确认发布此版本？相关下游将标为待同步，原内容不会被覆盖。"),"button primary compact"):null,
        n.draft?button("拒绝草稿",()=>submit({action:"reject",id:v.id,version:v.version},"确认放弃此草稿？"),"quiet"):null));
    return card;
  }
  function tree(s){
    const unit=s.nodes.find(n=>n.id==="unit")?.current;
    const byTask=new Map(s.tasks.map(t=>[t.id,t]));
    const sections=new Map();
    for(const n of s.nodes){
      const lesson=byTask.get((n.draft??n.current).taskId).lesson;
      if(!sections.has(lesson))sections.set(lesson,[]);
      sections.get(lesson).push(n);
    }
    if(!s.nodes.length)return small("生成结果将在这里等待确认。");
    const rendered=(sections.get(null)??[]).map(n=>artifact(n,s));
    if(!unit)return rendered;
    const mapped=new Set(s.nodes.filter(n=>n.current?.kind==="lesson"&&!n.stale.length)
      .flatMap(n=>n.current.parts.flatMap(p=>p.goals)));
    const missing=unit.parts.filter(g=>!mapped.has(g.id));
    rendered.push(missing.length ? small("尚未落实到已确认课时的目标 · "+missing.map(g=>g.text).join("、"))
      :small("全部单元目标已关联到已确认课时，教学效果仍需审校。"));
    unit.lessons.forEach((title,i)=>{
      const lesson=i+1,nodes=sections.get(lesson)??[];
      const pending=nodes.filter(n=>n.draft).length, stale=nodes.filter(n=>n.stale.length).length;
      const summary=nodes.length ? " · "+pending+" 待确认 · "+stale+" 待同步" : " · 待规划";
      rendered.push($("details",{class:"qh-entry",open:!!(pending||stale)},
        $("summary",{},"第 "+lesson+" 课 · "+title+summary),
        nodes.map(n=>artifact(n,s)),
        !nodes.length ? button("创建课时任务",()=>submit({action:"task",lesson,classroomId:null,minutes:defaultMinutes()},
          "创建 "+defaultMinutes()+" 分钟的通用课时任务？其他时长可在上方备课任务中指定。"),"button compact"):null));
    });
    return rendered;
  }
  function workspace(s){
    const views=[["tree","任务树"],["map","教学地图"],["list","产物列表"],["sync","待同步 "+s.nodes.filter(n=>n.stale.length).length]];
    const panel=group("任务树与产物",row(views.map(([id,label])=>button(label,()=>{
      mode=id;draw();host.querySelector(".qh-workspace")?.scrollIntoView({block:"start"});
    },id===mode?"button primary compact":"button compact"))));
    panel.classList.add("qh-workspace");
    if(mode==="map"){
      panel.append(mapPanel(s,{$,button,nameOf,artifact,focus,pick:id=>focus=id,discuss,enabled:!!definition}));
    }else if(mode==="tree"){
      const items=tree(s);panel.append(...(Array.isArray(items)?items:[items]));
    }else{
      const nodes=s.nodes.filter(n=>mode!=="sync"||n.stale.length);
      if(!nodes.length)panel.append(small(mode==="sync"?"暂无待同步内容":"暂无产物"));
      panel.append(...nodes.map(n=>artifact(n,s)));
    }
    return panel;
  }
  function draw(){
    const s=view.state;
    const pin=s.application?.definition;
    if(s.scope) definition=pin?choices.find(d=>d.id===pin.id&&d.version===pin.version):choices.find(d=>!d.application);
    const picker=select(choices.map((d,i)=>[i,d.name+" · v"+d.version+(d.application?"":" · 兼容模式")]));
    picker.value=String(choices.indexOf(definition));
    picker.onchange=()=>{definition=choices[Number(picker.value)];};
    const settings=group("备课应用",s.scope?
      small(pin?"已绑定 "+(definition?.name??pin.id)+" · v"+pin.version+(definition?"":" · 当前无权运行"):"兼容模式 · 沿用原有规则"):
      choices.length?[box("选择工作流版本",picker),small("首次绑定教材后固定应用版本，后续发布不会改变本项目。")]:small("暂无可用工作流，将沿用原有规则。"),
      s.application?$("details",{},$("summary",{},"查看产物与依赖"),
        s.application.policy.objects.map(o=>small(o.label+" ← "+(o.parents.map(nameOf).join("、")||"教材范围")+(o.review?" · 需复核":"")))):null);
    desk=view.quality?reviewDesk({$,input,button,box,select,row,small,api,submit,path,view,ui,launch,definition}):null;
    library=view.resources && s.scope?teachingLibrary({$,button,input,box,select,row,small,submit,api,path,go,nameOf,view,project,ui}):null;
    const queue=s.scope&&view.quality?approvals(s,{$,small,row,box,input,button,api,path,submit,launch,definition,
      focus:(id,ids)=>{
        if(id){mode="map";focus=id;}
        else{ui.review="points";ui.pointStatus="pending";ui.reviewIds=ids;}
        draw();host.querySelector(id?".qh-workspace":".qh-review")?.scrollIntoView({block:"start"});
      }}):null;
    host.replaceChildren(row($("strong",{},project.name+" · 修订 "+s.revision),button("刷新",async()=>{view=await api(path);draw();})),
      settings,...(queue?[queue]:[]),...(desk?[desk.panel()]:[]),materials(s),...(s.scope?[...(library?[library.panel()]:[]),tasks(s),workspace(s),
      $("details",{class:"panel"},$("summary",{},"近期变更"),
        view.history.map(h=>{
          const label="v"+h.revision+" · "+new Date(h.at).toLocaleString()+" · "+({approval:"处理审批",resume:"开始续办",resumed:"续办完成",interrupted:"续办中断",migrateEvidence:"迁移历史证据",importMaterials:"批量登记资料",completeMaterial:"补充原文",reviewMaterials:"处理资料",points:"登记知识点",correctPoint:"更正知识点",suggestPoints:"提议知识点",reviewPoints:"审核知识点",feedback:"提出质量问题",resolveFeedback:"处理质量问题",taskConditions:"确认任务条件",preference:"保存偏好",forgetPreference:"删除偏好",updateClass:"更新学情",saveAsset:"资产入库",assetState:"调整资产",reuseAsset:"复用资产",derive:"派生教案",refreshExercise:"更新共享版本",forkExercise:"拆分练习",scope:"绑定范围",verify:"核验资料",class:"保存班情",task:"新增任务",close:"关闭任务",propose:"提议",sync:"同步提议",selectParts:"采纳片段",draft:"编辑",review:"复核",publish:"发布",reject:"拒绝"}[h.action]??h.action);
          if(!h.title)return small(label);
          const body=$("div",{class:"qh-content"});
          return $("div",{},button(label+" · "+h.title,async()=>{
            if(body.textContent){body.replaceChildren();return;}
            const old=await api(path+"/history/"+h.revision);
            body.replaceChildren($("p",{},old.body),...old.parts.map(p=>small(p.id+" · "+p.text)));
          },"quiet"),body);
        }))]:[]));
  }
  draw();
  if(focus)host.querySelector(".qh-workspace")?.scrollIntoView({block:"start"});
}
