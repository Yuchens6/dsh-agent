const types={text:"文本",number:"数字",boolean:"是 / 否"};
const operators={present:"已填写",equals:"等于",contains:"包含",min:"不小于",max:"不大于"};
const severity={draft:"禁止保存",publish:"禁止发布",warn:"仅提示"};
const valid=k=>/^[a-z][a-z0-9_-]{0,39}$/.test(k)&&k!=="prototype"&&!Object.hasOwn(Object.prototype,k);
const unique=items=>new Set(items).size===items.length;
export function objectError(d){
  const {objects,relations}=d.objectPolicy;
  if(!d.workflow || !d.tools.includes("project.objects"))return "请保留工作流及项目对象工具";
  if(!objects.length||!unique(objects.map(o=>o.id))||!unique(relations.map(r=>r.id)))return "类型和关系标识必须唯一";
  const ready=new Set();
  for(const o of objects){
    if(!o.label.trim()||!unique(o.fields.map(f=>f.key))||o.fields.some(f=>!valid(f.key)||!f.label.trim()))
      return "请检查类型名称、字段名称和字段标识。标识以小写字母开头，可含数字、短横线及下划线";
    if(!unique(o.approvals.map(a=>a.trim()))||o.approvals.some(a=>!a.trim()))return "审批环节名称必填且不能重复";
    for(const r of o.rules){
      const f=o.fields.find(f=>f.key===r.field);
      if(!f||!r.message.trim()||r.operator!=="present"&&(typeof r.expected!==(f.type==="text"?"string":f.type)||
        typeof r.expected==="string"&&!r.expected.trim()||f.type==="number"&&!Number.isFinite(r.expected)))return "请补齐 "+o.label+" 的校验条件和提示";
    }
    if(relations.filter(r=>r.from===o.id).reduce((n,r)=>n+r.minimum,0)>64)return "单个对象必需引用不能超过 64 条";
  }
  for(const r of relations)if(!r.label.trim()||![r.minimum,r.maximum].every(Number.isInteger)||r.minimum<0||
    r.maximum<Math.max(1,r.minimum)||r.maximum>64)return "关系名称必填，数量须满足 0 ≤ 最少 ≤ 最多 ≤ 64，最多至少为 1";
  for(let i=0;i<objects.length;i++)for(const o of objects)if(relations.every(r=>!r.minimum||r.from!==o.id||ready.has(r.to)))ready.add(o.id);
  if(ready.size!==objects.length)return "必需关系形成循环，请取消其中一条必需引用";
  for(const s of d.workflow.steps)if(!s.access?.label.trim()||s.access.writes.length&&(!s.tools.includes("project.objects")||!s.access.content))
    return "请检查角色名称，允许起草的步骤需启用项目对象工具和正文读取权限";
  return null;
}
export function objectEditor(d,ui){
  const {$,editable,button,field,check,choose,pair,open,refresh,title,detail,note}=ui;
  const {objects,relations}=d.objectPolicy;
  const names=Object.fromEntries(objects.map(o=>[o.id,o.label]));
  function add(label,items,create,limit){
    return button("+ "+label,()=>{const item=create();items.push(item);open.add(item);refresh();},"button compact",!editable||items.length>=limit);
  }
  function remove(label,list,item,guard=()=>{},disabled=false){
    return button(label,()=>{guard();list.splice(list.indexOf(item),1);refresh();},"quiet danger",disabled||!editable);
  }
  function createRow(label,list,make,limit){
    const id=$("input",{"aria-label":label+"标识",placeholder:"英文标识",maxlength:40,disabled:!editable});
    const name=$("input",{"aria-label":label+"名称",placeholder:"显示名称",maxlength:80,disabled:!editable});
    return $("div",{class:"app-add"},id,name,add(label,list,()=>{
      const key=id.value.trim(),t=name.value.trim();
      if(!valid(key)||!t||list.some(a=>a.id===key))throw Error("请输入名称和唯一英文标识，标识以小写字母开头");
      return {id:key,label:t,...make()};
    },limit));
  }
  function ruleCard(o,r){
    const f=o.fields.find(f=>f.key===r.field);
    const allowed=["present","equals",...(f?.type==="number"?["min","max"]:f?.type==="text"?["contains"]:[])];
    return $("div",{class:"app-field"},pair(
      choose("检查字段",r.field,Object.fromEntries(o.fields.map(f=>[f.key,f.label])),v=>{r.field=v;r.operator="present";delete r.expected;}),
      choose("条件",r.operator,Object.fromEntries(allowed.map(k=>[k,operators[k]])),v=>{
        r.operator=v;delete r.expected;
        if(v!=="present")r.expected=f.type==="boolean"?true:f.type==="number"?0:"";
      })),
      r.operator==="present"?null:f?.type==="boolean"?choose("预期值",String(r.expected),{true:"是",false:"否"},v=>r.expected=v==="true"):
        field("预期值",r.expected,v=>r.expected=f?.type==="number"?(v.trim()?Number(v):undefined):v),
      pair(choose("未满足时",r.level,severity,v=>r.level=v),field("提示",r.message,v=>r.message=v,{maxlength:200})),
      remove("删除规则",o.rules,r));
  }
  function objectCard(o){
    return detail(o,title(o.label,o.id+" · "+o.fields.length+" 个字段 · "+o.approvals.length+" 个审批环节"),
      field("类型名称",o.label,v=>o.label=v,{maxlength:80}),$("h4",{},"字段"),
      o.fields.map(f=>$("div",{class:"app-field"},pair(
        field("字段标识",f.key,v=>{for(const r of o.rules)if(r.field===f.key)r.field=v;f.key=v;},{maxlength:40}),
        field("字段名称",f.label,v=>f.label=v,{maxlength:80})),
        pair(choose("字段类型",f.type,types,v=>{
          f.type=v;for(const r of o.rules)if(r.field===f.key){r.operator="present";delete r.expected;}
        }),$("div",{class:"actions"},check("必填",f.required,v=>f.required=v,!editable),remove("删除字段",o.fields,f,()=>{
          if(o.rules.some(r=>r.field===f.key))throw Error("请先删除使用此字段的规则");
        }))))),
      add("添加字段",o.fields,()=>({key:"",label:"",type:"text",required:false}),32),
      $("h4",{},"校验规则"),o.rules.map(r=>ruleCard(o,r)),
      o.fields.length?add("添加规则",o.rules,()=>({field:o.fields[0].key,operator:"present",message:"",level:"publish"}),32):note("添加字段后可配置规则。"),
      $("h4",{},"发布前确认"),note("项目所有者按顺序逐项确认。编辑草稿将清空确认记录。"),
      o.approvals.map((a,i)=>pair(field("环节 "+(i+1),a,v=>o.approvals[i]=v,{maxlength:80}),
        button("移除环节",()=>{o.approvals.splice(i,1);refresh();},"quiet danger",!editable))),
      $("div",{class:"actions"},add("添加审批环节",o.approvals,()=>"",8),
        remove("移除类型",objects,o,()=>{
          if(relations.some(r=>r.from===o.id||r.to===o.id))throw Error("请先移除相关关系");
          for(const s of d.workflow.steps)s.access.writes=s.access.writes.filter(k=>k!==o.id);
        },objects.length===1)));
  }
  function edge(r){
    return detail(r,title(r.label,names[r.from]+" → "+names[r.to]+" · "+r.id),
      field("关系名称",r.label,v=>r.label=v,{maxlength:80}),
      pair(choose("发起引用",r.from,names,v=>r.from=v),choose("被引用",r.to,names,v=>r.to=v)),
      pair(field("最少引用",r.minimum,v=>r.minimum=Number(v)),field("最多引用",r.maximum,v=>r.maximum=Number(v))),
      check("上游发布新版本时标记下游待同步",r.propagate,v=>r.propagate=v,!editable),remove("移除关系",relations,r));
  }
  return [$("h3",{},"对象类型"),...objects.map(objectCard),
    createRow("新增类型",objects,()=>({fields:[],rules:[],approvals:[]}),24),
    $("h3",{},"对象关系"),note("引用指向具体发布版本。最少引用为 0 时可选填。"),
    ...relations.map(edge),createRow("新增关系",relations,()=>({from:objects.at(-1).id,to:objects[0].id,minimum:0,maximum:1,propagate:true}),64)];
}
