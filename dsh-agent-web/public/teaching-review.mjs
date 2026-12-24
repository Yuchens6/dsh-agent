const kinds={textbook:"教材",guide:"教参",knowledge:"知识点",plan:"教案",standard:"课标",other:"其他"};
const statuses={indexed:"已登记索引",pending:"待校对",verified:"已核验",rejected:"已退回"};
const findings={citation:"错误引用",coverage:"覆盖缺口",accuracy:"内容错误",other:"其他"};
const scopeName=s=>s?[s.subject,s.grade,s.volume,s.edition,s.unit].join(" · "):"待归属";
const refLabel=e=>e.documentId+" · "+e.version+" · "+e.page+(e.lesson?" · 第 "+e.lesson+" 课":"");
const required=(c,label)=>{
  if(!c.value.trim())throw Error("请填写"+label);
  return c.value.trim();
};
export function reviewDesk({$,input,button,box,select,row,small,api,submit,path,view,ui,launch,definition}){
  const {state:s,quality:q}=view;
  const points=s.points??[],tickets=s.feedback??[];
  const source=id=>s.evidence.find(e=>e.id===id);
  const entry=(...children)=>$("div",{class:"qh-entry"},children);
  const grid=(...children)=>$("div",{class:"qh-detail"},children);
  const fold=(title,...children)=>$("details",{},$("summary",{},title),children);
  const pick=()=> $("input",{type:"checkbox"});
  const choice=(control,label)=>$("label",{class:"qh-choice"},control,label);
  const options=(labels,all)=>select([...(all?[["",all]]:[]),...Object.entries(labels)]);
  function importBox(){
    const file=$("input",{type:"file",accept:".json,application/json"});
    const preview=grid();
    const kind=options(kinds),doc=input(),version=input(),page=input(),quote=input("",true);
    async function inspect(){
      preview.replaceChildren();
      const f=file.files[0];
      if(!f)throw Error("请选择资料清单");
      let data;
      try{data=JSON.parse(await f.text());}catch{throw Error("无法读取 JSON 清单");}
      const entries=data?.entries??data?.evidence?.map(e=>({kind:"textbook",scope:data.scope,...e}));
      if(!Array.isArray(entries)||!entries.length||entries.length>500)throw Error("清单应包含 1 至 500 条 entries 或 evidence");
      const bad=entries.findIndex(e=>!e||!Object.hasOwn(kinds,e.kind)||!e.documentId||!e.version||e.quote&&!e.page);
      if(bad>=0)throw Error("请检查第 "+(bad+1)+" 条的资料类型、标识、版本或原文位置");
      preview.append(small("共 "+entries.length+" 条，待归属 "+entries.filter(e=>!e.scope).length+" 条。仅登记到本人资料库。"),
        ...entries.slice(0,5).map(e=>small(kinds[e.kind]+" · "+scopeName(e.scope)+" · "+e.documentId+" · "+e.version)),
        button("导入本批资料",()=>submit({action:"importMaterials",entries},"确认登记？重复项自动跳过，所有新正文等待核验。"),"button primary"));
    }
    const download=()=>{
      const body={entries:Object.keys(kinds).map(kind=>({kind,scope:s.scope,documentId:"",version:""}))};
      const a=$("a",{href:URL.createObjectURL(new Blob([JSON.stringify(body,null,2)],{type:"application/json"})),download:"teaching-materials.json"});
      a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
    };
    return fold("登记与批量导入",row(box("结构化清单",file),button("预览清单",inspect),button("下载空白模板",download,"quiet")),
      small("每条包含 kind、documentId、version。可附 scope、lesson、page 和 quote。省略范围将进入待归属队列，省略原文仅登记索引。"),preview,
      s.scope?grid(row(box("当前单元资料类型",kind),box("文档标识",doc),box("资料版本",version)),box("位置（可选）",page),box("原文（可稍后补充）",quote),
        row(button("登记单条资料",()=>{
          if(quote.value.trim()&&!page.value.trim())throw Error("有原文时须提供位置");
          return submit({action:"importMaterials",entries:[{kind:kind.value,scope:s.scope,documentId:required(doc,"文档标识"),
            version:required(version,"资料版本"),page:page.value.trim()||undefined,quote:quote.value.trim()||undefined}]});
        }))):small("请绑定教材后登记当前单元资料。"));
  }
  function map(groups,subject){
    const scopes=new Map();
    function group(scope){
      const key=JSON.stringify([scope.subject,scope.edition,scope.grade,scope.volume,scope.unit]);
      if(!scopes.has(key))scopes.set(key,{scope,counts:{}});
      return scopes.get(key);
    }
    if(s.scope)group(s.scope);
    for(const g of groups){
      if(!g.scope)continue;
      const {counts}=group(g.scope);
      (counts[g.kind]??={})[g.status]=g.count;
    }
    const rows=[...scopes.values()].filter(row=>!subject||row.scope.subject===subject)
      .sort((a,b)=>scopeName(a.scope).localeCompare(scopeName(b.scope),"zh-CN"));
    const cell=counts=>counts?$("td",{},Object.entries(counts).map(([k,n])=>$("span",{class:"qh-badge "+k},statuses[k]+" "+n))):
      $("td",{},$("span",{class:"muted"},"未接入"));
    return $("div",{class:"qh-matrix"},$("table",{},$("thead",{},$("tr",{},["学科 / 册次 / 版本 / 单元",...Object.values(kinds)].map(t=>$("th",{},t)))),
      $("tbody",{},rows.map(({scope,counts})=>$("tr",{},$("th",{},scopeName(scope)),Object.keys(kinds).map(k=>cell(counts[k])))))));
  }
  function inventory(){
    const body=grid(),filters=ui.filters??={page:1};
    let serial=0;
    const subject=select([]),status=options({...statuses,unassigned:"待归属"},"全部进度"),kind=options(kinds,"全部类型"),query=input(filters.query??"");
    kind.value=filters.kind??"";status.value=filters.status??"";
    async function load(){
      const request=++serial;
      const params=new URLSearchParams();
      for(const [k,v] of Object.entries(filters))if(v){
        if(k==="status"&&v==="unassigned")params.set("unassigned","1");else params.set(k,String(v));
      }
      body.replaceChildren(small("正在读取资料…"));
      try{
        const data=await api(path+"/materials?"+params);
        if(request!==serial)return;
        const subjects=new Set([s.scope?.subject,...data.groups.map(g=>g.scope?.subject)].filter(Boolean));
        subject.replaceChildren($("option",{value:""},"全部学科"),...[...subjects].map(t=>$("option",{value:t},t)));
        subject.value=filters.subject??"";
        const unassigned=data.groups.filter(g=>!g.scope).reduce((n,g)=>n+g.count,0);
        const previous=button("上一页",()=>{filters.page--;return load();},"quiet",data.page===1);
        const next=button("下一页",()=>{filters.page++;return load();},"quiet",data.page*data.pageSize>=data.total);
        body.replaceChildren(small("资料地图按学科汇总已登记的单元。待归属 "+unassigned+" 条。类型、进度和搜索仅筛选下方清单。"),
          map(data.groups,filters.subject),row($("strong",{},"资料清单 · "+data.total),previous,small("第 "+data.page+" 页"),next),
          reviewList(data.items));
      }catch(e){if(request===serial)body.replaceChildren(small(e.message),button("重试",load));}
    }
    const search=()=>{
      if(status.value==="unassigned")subject.value="";
      Object.assign(filters,{subject:subject.value,kind:kind.value,status:status.value,query:query.value.trim(),page:1});
      return load();
    };
    subject.onchange=()=>{if(status.value==="unassigned")status.value="";search();};
    status.onchange=kind.onchange=search;
    query.onkeydown=e=>{if(e.key==="Enter")search();};
    load();
    return grid(importBox(),row(box("学科",subject),box("资料类型",kind),box("进度",status),box("搜索年级、册次、文档",query),button("查找",search)),body);
  }
  function reviewList(items){
    if(!items.length)return small("暂无匹配记录。可先导入清单或登记索引。");
    const all=pick(),reason=input();
    const records=items.map(({id,entry:e,status,reason,revision})=>{
      const checkbox=pick(),page=input(e.page??""),quote=input(e.quote??"",true);
      return {checkbox,id,revision,element:entry(row(choice(checkbox,e.documentId+" · "+e.version),small(kinds[e.kind]+" · "+statuses[status])),
        small(scopeName(e.scope)+(e.page?" · "+e.page:"")+(e.lesson?" · 第 "+e.lesson+" 课":"")),
        e.quote?$("p",{class:"qh-content"},e.quote):null,reason?small("退回原因 · "+reason):null,
        status!=="verified"?fold(e.quote?"更正原文":"补充原文",box("位置",page),box("核对原文",quote),
          button("提交待校对",()=>submit({action:"completeMaterial",id,expected:revision,page:required(page,"位置"),quote:required(quote,"原文")}))):null)};
    });
    all.onchange=()=>records.forEach(i=>i.checkbox.checked=all.checked);
    function act(decision){
      const items=records.filter(i=>i.checkbox.checked).map(({id,revision})=>({id,revision}));
      if(!items.length)throw Error("请先选择资料");
      return submit({action:"reviewMaterials",items,decision,reason:decision==="reject"?required(reason,"退回原因"):undefined},
        decision==="verify"?"已核对 "+items.length+" 条原文、位置和教材版本？确认后将作为本项目可引用的依据。":
        decision==="assign"?"归属到 "+scopeName(s.scope)+"？":undefined);
    }
    return grid(row(choice(all,"全选本页"),button("归属当前单元",()=>act("assign"),"button",!s.scope),
      button("核验并引入项目",()=>act("verify"),"button primary",!s.scope),button("重新打开",()=>act("reopen"),"quiet")),
      row(box("退回原因",reason),button("退回所选资料",()=>act("reject"),"quiet")),records.map(r=>r.element));
  }
  function knowledge(){
    const name=input(),category=input(),description=input("",true);
    const evidence=select(s.evidence.map(e=>[e.id,refLabel(e)])),quote=small("");
    evidence.onchange=()=>quote.textContent=source(evidence.value)?.quote??"";
    evidence.onchange();
    const tasks=s.tasks.filter(t=>!t.closed&&!s.approvals?.some(a=>a.taskId===t.id&&!["completed","canceled"].includes(a.state)));
    const task=select(tasks.map(t=>[t.id,(t.lesson?"第 "+t.lesson+" 课":"单元")+" · "+(s.classes.find(c=>c.id===t.classroomId)?.name??"通用")+" · "+t.id.slice(0,6)]));
    const list=grid(),filter=options({pending:"待审核",approved:"已通过",rejected:"已退回"});
    filter.value=ui.pointStatus??"pending";
    filter.onchange=()=>{
      ui.pointStatus=filter.value;
      const records=points.filter(p=>p.status===filter.value && (!ui.reviewIds||ui.reviewIds.includes(p.id))).map(p=>{
        const checkbox=pick(),e=source(p.evidenceId);
        const title=input(p.name),type=input(p.category),content=input(p.description,true);
        const basis=select(s.evidence.map(e=>[e.id,refLabel(e)]));
        basis.value=p.evidenceId;
        const edit=p.status==="approved"?null:fold("更正候选",box("来源",basis),row(box("名称",title),box("类型",type)),
          box("内容",content),button("更正后重审",()=>{
            ui.pointStatus="pending";
            return submit({action:"correctPoint",id:p.id,name:required(title,"名称"),category:required(type,"类型"),
              description:required(content,"内容"),evidenceId:basis.value});
          }));
        return {id:p.id,checkbox,element:entry(choice(checkbox,p.name+" · "+p.category),$("p",{},p.description),
          small((p.runId?"智能体提议":"教师登记")+" · "+refLabel(e)),$("blockquote",{},e.quote),
          p.reviewedAt?small("处理于 "+new Date(p.reviewedAt).toLocaleString()+(p.reason?" · "+p.reason:"")):null,edit)};
      });
      const reason=input(),all=pick();
      all.onchange=()=>records.forEach(i=>i.checkbox.checked=all.checked);
      function act(decision){
        const ids=records.filter(i=>i.checkbox.checked).map(i=>i.id);
        if(!ids.length || ids.length>100)throw Error("每次请选择 1 至 100 个知识点");
        return submit({action:"reviewPoints",decision,ids,reason:decision==="reject"?required(reason,"退回原因"):undefined},
          decision==="approve"?"核验通过后，本项目匹配课时可读取这些知识点。确认通过？":undefined);
      }
      list.replaceChildren(!records.length?small("该状态暂无知识点。"):grid(
        row(choice(all,"全选 "+records.length+" 项"),filter.value==="pending"?[
          button("审核通过",()=>act("approve"),"button primary"),box("退回原因",reason),button("退回候选",()=>act("reject"),"quiet")]:
          button("重新审核",()=>act("reopen"))),records.map(i=>i.element)));
    };
    filter.onchange();
    const batch=ui.reviewIds?row(small("仅显示当前审批批次"),button("查看全部批次",()=>{delete ui.reviewIds;filter.onchange();batch.remove();},"quiet")):null;
    return grid(s.evidence.length?[
      fold("手动登记候选",box("已核验证据",evidence),quote,row(box("知识点名称",name),box("知识点类型",category)),box("释义",description),
        button("提交候选",()=>{ui.pointStatus="pending";return submit({action:"points",points:[{name:required(name,"名称"),category:required(category,"类型"),
          description:required(description,"释义"),evidenceId:evidence.value}]});})),
      tasks.length?row(box("提取范围",task),button("让资料助手提取",()=>launch(definition,task.value,
        "仅提取本次教学范围的知识点。由资料步骤使用 teaching_design 的 search 读取已核验原文，再调用 suggestPoints 提交候选，包含 name、category、description 和 evidenceId。等待教师审核，不生成其他草稿。"),"button",!definition)):small("创建备课任务后可由资料助手提取候选。")]:
      small("请先核验资料。"),batch,box("审核状态",filter),list);
  }
  function finding(v){
    const category=options(findings),note=input("",true),part=select([["","整份产物"],...v.parts.map(p=>[p.id,p.id+" · "+p.text.slice(0,36)])]);
    const citation=select(v.citations.map(id=>[id,refLabel(source(id))]));
    const basis=grid();
    category.onchange=citation.onchange=()=>basis.replaceChildren(...(category.value==="citation"?[box("错误引用位置",citation),small(source(citation.value)?.quote??"")]:[]));
    category.onchange();
    return fold("记录质量问题",row(box("问题类型",category),box("问题片段",part)),basis,box("问题说明",note),
      button("提交质量问题",()=>submit({action:"feedback",id:v.id,version:v.version,category:category.value,partId:part.value||undefined,
        citationId:category.value==="citation"?citation.value:undefined,note:required(note,"问题说明")})));
  }
  function quality(){
    const decided=q.adopted+q.declined;
    const open=tickets.filter(t=>!t.resolvedAt);
    const metric=(label,value)=>$("div",{},$("strong",{},String(value)),small(label));
    const card=t=>{
      const resolution=input();
      return entry(row($("strong",{},findings[t.category]),small(t.id+" · v"+t.version+(t.partId?" · "+t.partId:""))),
        $("p",{},t.note),t.citationId?small(refLabel(source(t.citationId))+" · "+source(t.citationId).quote):null,
        t.resolvedAt?small("已处理 · "+t.resolution):row(box("处理说明",resolution),button("标记已处理",()=>submit({
          action:"resolveFeedback",ticketId:t.ticketId,resolution:required(resolution,"处理说明")}))));
    };
    return grid($("div",{class:"qh-metrics"},metric("模型建议采纳率",decided?Math.round(q.adopted*100/decided)+"%":"—"),
      metric("未解决误引",open.filter(t=>t.category==="citation").length),metric("目标覆盖缺口",q.gaps.length),metric("待处理问题",open.length)),
      small("本项目共发布 "+q.published+" 份，拒绝 "+q.rejected+" 份。自启用评测起，模型建议采纳 "+q.adopted+" 份（含修订后采纳 "+q.revised+" 份），拒绝 "+q.declined+" 份。待定草稿不计入采纳率。"),
      fold("目标覆盖检查 · "+q.gaps.length,small("按当前草稿或正式版的关联编号检查。内容是否恰当仍需教师判断。"),
        q.gaps.map(g=>entry($("strong",{},g.reason),small(g.id+" · v"+g.version+" · "+g.goal+" · "+g.text)))),
      small("请从具体产物的「记录质量问题」登记误引或其他问题。未处理问题将阻止后续版本发布。更换错误引用后可继续发布，原问题保留供核对。"),
      open.map(card),fold("已处理记录 · "+(tickets.length-open.length),tickets.filter(t=>t.resolvedAt).map(card)));
  }
  function panel(){
    const tabs=[["inventory","资料地图",inventory],["points","知识点审核 · "+points.filter(p=>p.status==="pending").length,knowledge],
      ["quality","质量评测",quality]];
    const body=grid(),header=row();
    function show(id){
      ui.review=id;
      header.replaceChildren(...tabs.map(([key,label])=>button(label,()=>show(ui.review===key?null:key),key===id?"button primary compact":"button compact")));
      const tab=tabs.find(([key])=>key===id);
      body.replaceChildren(...(tab?[tab[2]()]:[]));
      body.hidden=!tab;
    }
    show(ui.review);
    return $("section",{class:"panel qh-review"},header,body);
  }
  function citations(v){
    const task=s.tasks.find(t=>t.id===v.taskId);
    const checks=s.evidence.filter(e=>!task?.lesson||!e.lesson||e.lesson===task.lesson).map(e=>{
      const c=pick();c.checked=v.citations.includes(e.id);
      return {id:e.id,c,element:choice(c,refLabel(e)+" · "+e.quote.slice(0,100))};
    });
    return {element:fold("调整资料引用",checks.map(i=>i.element)),read(){
      const ids=checks.filter(i=>i.c.checked).map(i=>i.id);
      if(!ids.length)throw Error("至少保留一条已核验依据");
      return ids;
    }};
  }
  return {panel,finding,citations};
}
