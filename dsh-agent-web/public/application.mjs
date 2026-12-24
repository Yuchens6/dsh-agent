import {objectError,objectEditor} from "./object-editor.mjs";
const scopes={unit:"单元共用",lesson:"课时共用",variant:"按课时和班级"};
const coverage={all:"完整覆盖，缺失阻断",partial:"允许覆盖部分目标",warn:"缺失仅提示",off:"不检查覆盖率"};
const keyOK=k=>/^[a-z][a-z0-9_-]{0,39}$/.test(k) && k!=="prototype" && !Object.hasOwn(Object.prototype,k);
const unique=ids=>new Set(ids).size===ids.length;
const availableSkills=d=>[...d.skills,...(d.skillLibrary?.mode==="selected"?d.skillLibrary.skills:[])];
function layers(objects){
  const done=new Set(),rows=[];
  while(done.size<objects.length){
    const row=objects.filter(o=>!done.has(o.id)&&o.parents.every(id=>done.has(id)));
    if(!row.length) return null;
    row.forEach(o=>done.add(o.id));rows.push(row);
  }
  return rows;
}
export function applicationError(d){
  if(d.objectPolicy)return objectError(d);
  if(!d.application)return null;
  const {objects,defaultMinutes,evidenceLimit,historyLimit}=d.application;
  if(!d.workflow || !d.tools.includes("teaching.design"))return "应用必须保留工作流和教学设计工具";
  for(const [v,max,label] of [[defaultMinutes,480,"默认时长"],[evidenceLimit,50,"证据条数"],[historyLimit,100,"历史条数"]])
    if(!Number.isInteger(v)||v<1||v>max)return label+"应为 1–"+max+" 的整数";
  if(!unique(objects.map(o=>o.id))||!layers(objects))return "产物标识重复、缺少上游或存在循环依赖";
  const rank=Object.keys(scopes);
  for(const o of objects){
    if(!keyOK(o.id)||!o.label.trim())return "请检查产物名称和标识";
    if(o.id!=="unit"&&!o.parents.length || o.scope==="variant"&&!o.parents.includes("lesson") ||
       o.parents.some(id=>rank.indexOf(objects.find(p=>p.id===id)?.scope)>rank.indexOf(o.scope)))return o.label+" 的上游与作用范围不匹配";
    if(!unique(o.fields.map(f=>f.key))||o.fields.some(f=>!keyOK(f.key)||!f.label.trim()))return o.label+" 的字段标识应唯一，以小写字母开头，最多 40 位，字段名称必填";
  }
  for(const o of objects.filter(o=>o.skillId)){
    const writers=d.workflow.steps.filter(step=>step.access?.writes.includes(o.id));
    if(!availableSkills(d).some(a=>a.id===o.skillId)||!writers.length||writers.some(w=>w.access.skillIds&&!w.access.skillIds.includes(o.skillId)))
      return o.label+" 的推荐技能必须已选择并授权给所有起草角色";
  }
  for(const s of d.workflow.steps){
    if(!s.access?.label.trim())return "请填写步骤角色名称";
    if(s.access.writes.length&&(!s.access.content||!s.tools.includes("teaching.design")))return s.access.label+" 起草时需读取正文并启用教学设计工具";
    if(s.tools.includes("knowledge.search")&&(!s.access.knowledge||!s.tools.includes("teaching.design")))return s.access.label+" 检索时需开启知识源权限和教学设计工具";
  }
  return null;
}
export function applicationPanel(d,ui){
  const {$,field,check,button,editable,changed,skillNames}=ui;
  const config=d.objectPolicy??d.application,objects=config.objects;
  const wrap=$("section",{class:"panel app-config"});
  const open=new Set();
  const note=t=>$("p",{class:"small muted"},t);
  const pair=(...c)=>$("div",{class:"two-columns"},c);
  const checks=c=>$("div",{class:"checks"},c);
  const toggle=(a,v,on)=>on?[...a,v]:a.filter(i=>i!==v);
  const choose=(title,value,items,fn)=>{
    const select=$("select",{disabled:!editable,onChange:e=>{fn(e.target.value);refresh();}},
      Object.entries(items).map(([k,v])=>$("option",{value:k},v)));
    select.value=value;
    return $("label",{class:"field"},$("span",{},title),select);
  };
  const detail=(key,title,...body)=>{
    const card=$("details",{class:"app-card",open:open.has(key)},$("summary",{},title),$("div",{class:"app-body"},body));
    card.addEventListener("toggle",()=>{if(card.isConnected)card.open?open.add(key):open.delete(key);});
    return card;
  };
  const title=(name,caption)=>[$("strong",{},name),$("small",{},caption)];
  const roleCard=(s,i)=>{
    const r=s.access;
    const skills=availableSkills(d);
    return detail(s,title(r.label,(i+1)+" / "+s.id+" · "+(r.writes.length+" 类产物")),
      field("角色名称",r.label,v=>r.label=v,{maxlength:80}),
      checks([check("读取产物正文",r.content,v=>r.content=v,!editable),
        check("使用个人记忆",r.memory!==false,v=>r.memory=v,!editable||!d.memory?.enabled),
        d.application?[
          check("查看核验资料目录",r.directory??(r.knowledge||r.content),v=>{
            r.directory=v;if(!v){r.readEvidence=false;r.proposePoints=false;}refresh();
          },!editable),
          check("读取核验原文与知识点",r.readEvidence??(r.knowledge||r.content),v=>{
            r.readEvidence=v;if(v)r.directory=true;else r.proposePoints=false;refresh();
          },!editable),
          check("提议知识点并暂停待审",r.proposePoints??r.knowledge,v=>{
            r.proposePoints=v;if(v){r.directory=true;r.readEvidence=true;}refresh();
          },!editable),
          check("保存草稿后暂停待审",!!r.pauseAfterDraft,v=>r.pauseAfterDraft=v,!editable||!r.writes.length)
        ]:null,
        d.application?check("读取班级画像",r.classroom,v=>r.classroom=v,!editable):null,
        d.tools.includes("knowledge.search")?check("允许知识源检索",r.knowledge,v=>{
          r.knowledge=v;s.tools=toggle(s.tools.filter(k=>k!=="knowledge.search"),"knowledge.search",v);ui.redraw();
        },!editable):null]),
      $("h4",{},"允许起草"),checks(objects.map(o=>check(o.label,r.writes.includes(o.id),v=>{
        r.writes=toggle(r.writes,o.id,v);refresh();
      },!editable))),
      check("继承智能体的全部可用技能",!r.skillIds,v=>{if(v)delete r.skillIds;else r.skillIds=[];refresh();},!editable),
      r.skillIds?checks(skills.map(a=>check((skillNames.get(a.id)??a.name??a.id)+" · v"+a.version,r.skillIds.includes(a.id),
        v=>r.skillIds=toggle(r.skillIds,a.id,v),!editable))):null,
      r.skillIds?note("未勾选技能时，此步骤不加载任何技能。"):null);
  };
  function artifactCard(o){
    const fixed=["unit","lesson"].includes(o.id);
    const selectParents=objects.filter(p=>p!==o);
    const parents=Object.fromEntries(o.parents.map(id=>[id,objects.find(p=>p.id===id)?.label??id]));
    return detail(o,title(o.label,o.id+" · "+scopes[o.scope]+(o.review?" · 需复核":"")),
      pair(field("产物名称",o.label,v=>o.label=v,{maxlength:80}),fixed?note("基础契约 · "+scopes[o.scope]):
        choose("作用范围",o.scope,scopes,v=>{
          o.scope=v;o.parents=v==="unit"?["unit"]:["lesson"];delete o.activityFrom;
        })),
      fixed?null:[$("h4",{},"直接上游"),checks(selectParents.map(p=>check(p.label,o.parents.includes(p.id),v=>{
        o.parents=toggle(o.parents,p.id,v);if(!v&&o.activityFrom===p.id)delete o.activityFrom;refresh();
      },!editable||o.scope==="variant"&&p.id==="lesson"))),
      pair(choose("目标来源",o.parents[0],parents,v=>o.parents=[v,...o.parents.filter(id=>id!==v)]),
        choose("活动编号来源",o.activityFrom??"",{"":"无需关联",...parents},v=>{if(v)o.activityFrom=v;else delete o.activityFrom;}))],
      choose("推荐技能",o.skillId??"",{"":"按需选择",...Object.fromEntries(availableSkills(d).map(a=>
        [a.id,(skillNames.get(a.id)??a.name??a.id)+" · v"+a.version]))},id=>{if(id)o.skillId=id;else delete o.skillId;}),
      o.id==="unit"?null:choose("目标覆盖",o.coverage,coverage,v=>o.coverage=v),
      checks([check("时长总和须匹配任务",o.duration,v=>o.duration=v,!editable),
        check("须填写答案、解析、难度及知识点",o.answers,v=>o.answers=v,!editable),
        check("发布前单独复核",o.review,v=>{o.review=v;refresh();},!editable),
        fixed?null:check("同任务下游可引用此草稿",o.allowDraftInput,v=>o.allowDraftInput=v,!editable)]),
      $("h4",{},"自定义字段"),
      o.fields.map(f=>$("div",{class:"app-field"},
        pair(field("字段标识",f.key,v=>f.key=v,{maxlength:40}),field("字段名称",f.label,v=>f.label=v,{maxlength:80})),
        pair(choose("数据类型",f.type,{text:"文本",number:"数字",boolean:"是 / 否"},v=>f.type=v),
          $("div",{class:"actions"},check("必填",f.required,v=>f.required=v,!editable),
          button("删除字段",()=>{o.fields=o.fields.filter(a=>a!==f);refresh();},"quiet danger",!editable))))),
      $("div",{class:"actions"},button("+ 添加字段",()=>{o.fields.push({key:"",label:"",type:"text",required:false});refresh();},"button compact",!editable||o.fields.length>=16),
        fixed?null:button("移除产物",()=>{
          if(objects.some(p=>p.parents.includes(o.id)))throw Error("请先解除其他产物对此项的依赖");
          objects.splice(objects.indexOf(o),1);
          for(const step of d.workflow.steps)step.access.writes=step.access.writes.filter(k=>k!==o.id);
          refresh();
        },"quiet danger",!editable)));
  }
  function presets(){
    const outputs=[["transcript","逐字稿"],["worksheet","导学案"],["presentation_notes","说课稿"],["blackboard","板书"]];
    const roles=d.workflow.steps.filter(s=>s.access?.content&&s.tools.includes("teaching.design"));
    const writer=$("select",{"aria-label":"起草角色",disabled:!editable},roles.map(s=>$("option",{value:s.id},s.access.label)));
    writer.value=roles.find(s=>s.access.writes.includes("plan"))?.id??roles[0]?.id??"";
    const skills=availableSkills(d);
    const recommended=$("select",{"aria-label":"模板推荐技能",disabled:!editable},$("option",{value:""},"按需选择"),
      skills.map(s=>$("option",{value:s.id},(skillNames.get(s.id)??s.name??s.id)+" · v"+s.version)));
    return detail("teaching-presets","添加常用教学产物",note("沿用课时目标与教案。可从已选技能中指定推荐版本，添加时仅向选定的起草角色补充所需权限。"),
      pair(writer,recommended),checks(outputs.map(([id,label])=>button("+ "+label,()=>{
        const role=roles.find(s=>s.id===writer.value);
        if(!role)throw Error("请先配置包含正文与教学工具的起草角色");
        const skillId=recommended.value;
        const item={id,label,scope:"variant",parents:objects.some(o=>o.id==="plan")?["lesson","plan"]:["lesson"],
          coverage:"warn",duration:false,answers:false,allowDraftInput:false,review:false,fields:[],...(skillId?{skillId}:{})};
        objects.push(item);
        role.access.writes.push(id);
        if(skillId && role.access.skillIds&&!role.access.skillIds.includes(skillId))role.access.skillIds.push(skillId);
        open.add(item);refresh();
      },"button compact",!editable||objects.length>=24||objects.some(o=>o.id===id)))));
  }
  const newKey=$("input",{maxlength:40,placeholder:"英文标识，如 reflection","aria-label":"新产物标识",disabled:!editable});
  const newName=$("input",{maxlength:80,placeholder:"显示名称，如 教学反思","aria-label":"新产物名称",disabled:!editable});
  const preview=$("div",{class:"app-graph","aria-live":"polite"});
  function update(){
    const error=applicationError(d),rows=d.objectPolicy?[]:layers(objects);
    const manual=objects.filter(o=>!d.workflow.steps.some(s=>s.access?.writes.includes(o.id)));
    const names=new Map(objects.map(o=>[o.id,o.label]));
    const links=d.objectPolicy?.relations.map(r=>$("div",{class:"app-layer"},
      $("span",{},names.get(r.from)),$("small",{},r.label+" →"),$("span",{},names.get(r.to))))??[];
    preview.replaceChildren(...links,...(rows??[]).map((list,i)=>$("div",{class:"app-layer"},
      $("small",{},"第 "+(i+1)+" 层"),list.map(o=>$("span",{},o.label)))),
      ...(manual.length?[note("尚未授权角色起草 · "+manual.map(o=>o.label).join("、"))]:[]),
      ...(error?[$("p",{class:"banner"},error)]:[]));
  }
  function refresh(){changed();render();}
  function render(){
    for(const s of d.workflow.steps)if(s.access.skillIds)
      s.access.skillIds=s.access.skillIds.filter(id=>availableSkills(d).some(a=>a.id===id));
    wrap.replaceChildren($("div",{class:"panel-heading"},$("h2",{},"应用规则"),$("span",{class:"pill blue"},objects.length+" 类产物")),
      ...(d.objectPolicy?[note("首次绑定后固定版本，所有对象均由项目所有者发布。"),preview,
        ...objectEditor(d,{...ui,choose,pair,open,refresh,title,detail,note})]:[
      note("项目首次绑定时锁定版本。所有草稿均需教师发布，可按产物增加复核。"),
      $("div",{class:"app-limits"},[["defaultMinutes","默认分钟数"],["evidenceLimit","单次证据条数"],["historyLimit","近期变更条数"]].map(
        ([k,t])=>field(t,config[k],v=>config[k]=Number(v),{inputmode:"numeric"}))),
      $("h3",{},"依赖预览"),preview,$("h3",{},"产物与校验"),presets(),...objects.map(artifactCard),
      $("div",{class:"app-add"},newKey,newName,button("+ 添加产物",()=>{
        const id=newKey.value.trim(),label=newName.value.trim();
        if(!keyOK(id)||objects.some(o=>o.id===id)||!label)throw Error("请输入唯一的英文标识和显示名称。标识以小写字母开头，可含数字、短横线和下划线。");
        const item={id,label,scope:"variant",parents:["lesson"],coverage:"all",duration:false,answers:false,allowDraftInput:false,review:false,fields:[]};
        objects.push(item);newKey.value="";newName.value="";open.add(item);refresh();
      },"button compact",!editable||objects.length>=24))]),
      $("h3",{},"角色与权限"),note("每个角色对应下方一个工作流步骤。勾选的是工具可直接读取的内容，步骤之间仍会传递上一步输出。"),
      ...d.workflow.steps.map(roleCard));
    update();
  }
  wrap.addEventListener("input",update);render();
  return wrap;
}
