import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// Run the actual composer and native <dialog> in a disposable Chromium profile.
// Only the synthetic authenticated API fixture below is reachable from the test page.
test("Web 最近会话 → 发送 → 取消保留草稿 → 升级并且仅发送一次", { skip: !process.env.DSH_TEST_CHROME }, async t => {
  const fixture = `<script type="module">
    const posts = [], session = { id: "s1", agentDefinitionId: "docs", agentDefinitionVersion: 1, title: "文档助手" };
    const replies = {
      "/auth/session": { authenticated: true, csrfToken: "test" },
      "/api/v1/me": { uid: "alice", tenantId: "team" },
      "/api/v1/sessions?limit=20": { items: [session] },
      "/api/v1/sessions/s1/upgrade": { sessionId: "s1", definitionId: "docs", fromVersion: 1, targetVersion: 2, idle: true, compatible: false },
    };
    window.fetch = async (path, init = {}) => {
      if (path === "/api/v1/sessions/s1/messages") {
        posts.push(JSON.parse(init.body));
        return Response.json({ id: "m1", sessionId: "s1", role: "user", content: "继续" }, { status: 202 });
      }
      if (path.startsWith("/events/")) return new Response(null, { status: 503 });
      return Response.json(replies[path] ?? { items: [], nextCursor: null });
    };
    const wait = () => new Promise(resolve => setTimeout(resolve, 50));
    const find = selector => document.querySelector(selector);
    try {
      await import("/app.mjs");
      find(".recent").click();
      await wait();
      const input = find("#message-input");
      input.value = "继续";
      input.dispatchEvent(new Event("input"));
      find(".composer").requestSubmit();
      await wait();
      const modal = find("dialog[open]");
      if (posts.length || !modal.textContent.includes("检查点")) throw Error("prompt");
      modal.querySelector("button").click();
      await wait();
      if (posts.length || find("#message-input").value !== "继续") throw Error("cancel");
      find(".composer").requestSubmit();
      await wait();
      find("dialog[open] button.primary").click();
      await wait();
      if (posts.length !== 1 || posts[0].versionChoice.action !== "upgrade" || posts[0].versionChoice.targetVersion !== 2 ||
          !find(".page-heading").textContent.includes("v2")) throw Error("submit");
      document.body.dataset.outcome = "passed";
    } catch (error) { document.body.dataset.outcome = error.message; }
  </script>`;
  await chromeFixture(t,fixture);
});

async function chromeFixture(t,fixture) {
  const assets = new URL("../dsh-agent-web/public/", import.meta.url);
  const profile = await mkdtemp(join(tmpdir(), "dsh-upgrade-browser-"));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const index = await readFile(new URL("index.html", assets), "utf8");
  const server = createServer(async (req, res) => {
    if (req.url === "/") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      return res.end(index.replace('<script type="module" src="/app.mjs"></script>', fixture));
    }
    if (/^\/[a-z-]+\.(css|mjs)$/.test(req.url)) {
      res.setHeader("content-type", req.url.endsWith(".css") ? "text/css" : "text/javascript");
      return res.end(await readFile(new URL(req.url.slice(1), assets)));
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { stdout } = await promisify(execFile)(process.env.DSH_TEST_CHROME, [
    "--headless", "--disable-background-networking", "--no-first-run", "--disable-sync", "--disable-extensions",
    "--user-data-dir=" + profile, "--dump-dom", "--virtual-time-budget=3000", "http://127.0.0.1:" + server.address().port,
  ], { windowsHide: true, timeout: 20000 });
  assert.equal(stdout.match(/<body data-outcome="([^"]+)"/)?.[1], "passed", stdout.slice(-700));
}

test("Web 个人记忆开关、审批及编辑器重点分类", {skip:!process.env.DSH_TEST_CHROME}, async t=>{
  await chromeFixture(t,`<script type="module">
    const agent={id:"docs",version:1,name:"演示助手",description:"文档",tools:[],skills:[],systemPrompt:"test",
      model:{name:"test"},execution:{maxTurns:3,maxOutputTokens:2048,timeoutSeconds:60}};
    let memory={enabled:false,requireApproval:true,items:[{id:"one",version:1,key:"theme",category:"风格",content:"音乐",state:"pending",updatedAt:new Date().toISOString()}]};
    const replies={
      "/auth/session":{authenticated:true,csrfToken:"test"},"/api/v1/me":{uid:"alice",tenantId:"team"},
      "/api/v1/studio":{canPublish:true,enabled:true,items:[]},"/api/v1/definitions":{items:[agent]},
      "/api/v1/definitions/docs/versions/1":agent
    };
    window.fetch=async(path,init={})=>{
      if(path==="/api/v1/memories"){
        if(init.body){
          const change=JSON.parse(init.body);
          if(change.action==="settings")memory.enabled=change.enabled;
          if(change.action==="approve" && change.id==="one")memory.items[0].state="active";
        }
        return Response.json(memory);
      }
      return Response.json(replies[path]??{items:[]});
    };
    const wait=()=>new Promise(resolve=>setTimeout(resolve,60));
    const click=async label=>{
      const item=[...document.querySelectorAll("button")].find(n=>n.textContent.includes(label));
      if(!item)throw Error("Missing "+label);
      item.click();await wait();
    };
    const confirm=async()=>{ document.querySelector("dialog[open] .primary").click();await wait(); };
    try{
      await import("/app.mjs");
      await click("我的记忆");
      await click("开启记忆");await confirm();
      await click("确认保存");await confirm();
      if(!memory.enabled||memory.items[0].state!=="active")throw Error("approval");
      await click("智能体");await click("创建智能体");
      document.querySelector(".template-option").click();await wait();
      document.querySelector(".memory-panel input[type=checkbox]").click();await wait();
      await click("添加分类");
      if(!document.querySelector(".memory-category")||!document.querySelector(".memory-panel textarea"))throw Error("missing policy");
      document.body.dataset.outcome="passed";
    }catch(error){document.body.dataset.outcome=error.message;}
  </script>`);
});

test("Web 通用对象配置、项目绑定、审批与任务对话",{skip:!process.env.DSH_TEST_CHROME},async t=>{
  const agent=JSON.parse(await readFile(new URL("../dsh-agent-catalog/definitions/project-research.v1.json",import.meta.url),"utf8"));
  await chromeFixture(t,`<script type="module">
    const agent=${JSON.stringify(agent)};
    const view={revision:0,nodes:[],tasks:[],history:[]};
    const replies={
      "/config":{projectsEnabled:true},"/auth/session":{authenticated:true,csrfToken:"test"},"/api/v1/me":{uid:"alice",tenantId:"team"},
      "/api/v1/studio":{canPublish:true,enabled:true,items:[]},"/api/v1/definitions":{items:[{...agent,kind:"workflow"}]},
      "/api/v1/definitions/project-research/versions/1":agent,
      "/api/v1/projects?limit=20":{items:[{name:"研究项目",id:"p1",revision:1,workspaceId:"w1"}]}
    };
    let payload,sent;
    window.fetch=async(path,init={})=>{
      const c=init.body&&JSON.parse(init.body);
      if(path==="/api/v1/studio/agents"){payload=c;return Response.json({...c,version:1});}
      if(path==="/api/v1/projects/p1/objects"){
        if(c){
          if(c.action==="bind" && c.definition?.id===agent.id && !c.policy)view.binding={definition:c.definition,policy:agent.objectPolicy};
          if(c.action==="draft")view.nodes.push({id:"node1",draft:{...c.draft,version:2,blocks:[],warnings:[]},approved:[],stale:[]});
          if(c.action==="approve")view.nodes[0].approved.push("核对原始记录");
          if(c.action==="publish"){const n=view.nodes[0];n.current=n.draft;delete n.draft;}
          if(c.action==="task")view.tasks.push({...c,id:"task1",status:"pending"});
          if(c.action==="transition")view.tasks[0].status=c.status;
          view.revision++;
        }
        return Response.json(view);
      }
      if(path==="/api/v1/sessions/start"){sent=c;return Response.json({},{status:503});}
      return Response.json(replies[path]??{items:[]});
    };
    const wait=()=>new Promise(resolve=>setTimeout(resolve,55));
    const find=(sel,label)=>[...document.querySelectorAll(sel)].find(n=>n.textContent.includes(label));
    async function click(label,sel="button"){
      const el=find(sel,label);
      if(!el)throw Error("缺少 "+label+" / "+document.querySelector("#notice").textContent);
      el.click();await wait();
    }
    const confirm=()=>click("确认","dialog[open] .primary");
    function set(label,value){
      const el=find("label.field",label)?.querySelector("input,textarea")??document.querySelector('[aria-label="'+label+'"]');
      if(!el)throw Error("缺少字段 "+label);
      el.value=value;el.dispatchEvent(new Event("input",{bubbles:true}));
    }
    try{
      await import("/app.mjs");await click("工作流");await click("查看 / 自定义");
      set("唯一标识","research");
      set("新增类型标识","note");set("新增类型名称","笔记");await click("+ 新增类型");
      set("新增关系标识","ref");set("新增关系名称","参考");await click("+ 新增关系");
      await click("发布 v1");await confirm();
      if(payload.objectPolicy.objects.length!==3||payload.objectPolicy.relations.length!==2)throw Error("未保存配置");
      await click("个人项目");await click("进入项目");await click("项目任务中心");await click("绑定应用");await confirm();
      await click("新建对象");set("对象标题","记录 A");set("实验方法","A");set("样本数量","6");set("实验结果","B");await click("保存草稿");
      await click("确认 · 核对原始记录");await confirm();await click("发布对象");await confirm();
      if(view.nodes[0].current.values.samples!==6)throw Error("数字字段错误");
      await click("任务 0");await click("创建任务");set("任务名称","分析记录");await click("保存任务");
      await click("开始任务");await click("发起对话");await click("发送");
      if(sent?.projectId!=="p1"||sent.taskId!=="task1"||sent.definition.id!==agent.id)throw Error("未绑定会话");
      document.body.dataset.outcome="passed";
    }catch(e){document.body.dataset.outcome=e.message;}
  </script>`);
});

test("Web 青禾资料地图导入核验、知识点审核、误引处理与依据修订",{skip:!process.env.DSH_TEST_CHROME},async t=>{
  await chromeFixture(t,`<script type="module">
    const scope={subject:"数学",grade:"七年级",edition:"测试版",volume:"上",unit:"一"};
    const entry={kind:"textbook",scope,documentId:"教材",version:"1",page:"第1页",quote:"核对原文"};
    const version={id:"unit",kind:"unit",title:"学习",body:"正文",parts:[{id:"a",text:"活动",goals:[]}],
      inputs:[],citations:["e"],memories:[],version:2,taskId:"u",locked:[],issues:[],lessons:["第一课"]};
    const view={state:{scope,revision:1,classes:[],tasks:[{id:"u",minutes:45,lesson:null}],points:[],feedback:[],
      evidence:[{...entry,id:"e"}],nodes:[{id:"unit",current:version,stale:[]}]},history:[],impacts:[],
      quality:{published:1,rejected:0,adopted:1,declined:0,revised:0,gaps:[]}};
    const replies={"/config":{projectsEnabled:true},"/auth/session":{authenticated:true,csrfToken:"test"},
      "/api/v1/me":{uid:"alice",tenantId:"t"},"/api/v1/studio":{canPublish:false,items:[]},
      "/api/v1/definitions":{items:[{id:"qh",version:1,name:"青禾",tools:["teaching.design"],kind:"workflow"}]},
      "/api/v1/projects?limit=20":{items:[{id:"p",workspaceId:"ws",name:"项目",revision:1}]}};
    const ops=[];
    const inventory={items:[],total:0,page:1,pageSize:30,groups:[]};
    const storage={format:"embedded",evidence:1,missing:1,merged:0};
    window.fetch=async (path,init={})=>{
      if(path==="/api/v1/projects/p/teaching/storage")return Response.json(storage);
      if(path.startsWith("/api/v1/projects/p/teaching/materials?"))return Response.json(inventory);
      if(path==="/api/v1/projects/p/teaching"){
        if(init.body){
          const op=JSON.parse(init.body);ops.push(op);
          if(view.state.revision++!==op.revision)throw Error("revision");
          if(op.action==="importMaterials"){
            inventory.items.push({entry:op.entries[0],id:"i",revision:1,status:"pending"});
            inventory.groups.push({kind:"textbook",scope,count:1,status:"pending"});inventory.total=1;
          }
          if(op.action==="reviewMaterials")view.state.evidence.push({...entry,page:"第2页",id:"e2"});
          if(op.action==="points"){
            view.state.points.push({...op.points[0],id:"k",status:"pending"});
            view.state.approvals=[{id:"w",taskId:"u",state:"waiting",label:"提取",stepId:"extract",next:"design",pointIds:["k"],createdAt:new Date()}];
          }
          if(op.action==="migrateEvidence")Object.assign(storage,{format:"rows",missing:0});
          if(op.action==="approval"&&op.id==="w"&&op.decision==="approve")view.state.approvals[0].state="ready";
          if(op.action==="reviewPoints")view.state.points[0].status="approved";
          if(op.action==="feedback")view.state.feedback.push({...op,ticketId:"t"});
          if(op.action==="resolveFeedback")view.state.feedback[0].resolvedAt="now";
        }
        return Response.json(view);
      }
      return Response.json(replies[path]??{items:[]});
    };
    const wait=()=>new Promise(resolve=>setTimeout(resolve,55));
    const click=async label=>{
      const b=[...document.querySelectorAll("button,summary")].find(el=>el.textContent.includes(label));
      if(!b)throw Error("missing "+label);
      b.click();await wait();
      const confirm=document.querySelector("dialog[open] .primary");if(confirm){confirm.click();await wait();}
    };
    function fill(label,value){
      const f=[...document.querySelectorAll(".qh label.field")].find(el=>el.textContent.includes(label));
      if(!f)throw Error("missing "+label);f.querySelector("input,textarea").value=value;
    }
    try{
      await import("/app.mjs");
      await click("个人项目");await click("进入项目");await click("青禾备课");
      await click("资料地图");await click("登记与批量导入");
      const transfer=new DataTransfer();
      transfer.items.add(new File([JSON.stringify({entries:[entry]})],"materials.json"));
      document.querySelector(".qh-review input[type=file]").files=transfer.files;
      await click("预览清单");
      for(let i=0;i<12&&!document.querySelector(".qh-review").textContent.includes("导入本批资料");i++)await wait();
      await click("导入本批资料");
      if(!document.querySelector(".qh-matrix").textContent.includes("待校对 1"))throw Error("map");
      document.querySelector(".qh-review .qh-choice input").click();await click("核验并引入项目");
      await click("知识点审核");await click("手动登记候选");
      fill("知识点名称","方程");fill("知识点类型","概念");fill("释义","含未知数的等式");
      await click("提交候选");await click("审核本批知识点");document.querySelector(".qh-review .qh-choice input").click();await click("审核通过");
      await click("记录质量问题");fill("问题说明","错误页码");await click("提交质量问题");
      await click("质量评测");fill("处理说明","确认页码");await click("标记已处理");
      await click("编辑");await click("调整资料引用");
      document.querySelectorAll(".qh-edit .qh-choice input").forEach(c=>c.click());
      await click("保存草稿");
      if(ops.map(o=>o.action).join()!=="importMaterials,reviewMaterials,points,reviewPoints,feedback,resolveFeedback,draft"||
        ops[1].items[0].id!=="i"||ops[4].citationId!=="e"||ops.at(-1).draft.citations.join()!=="e2")throw Error(JSON.stringify(ops));
      await click("确认通过");
      if(!document.querySelector(".qh-approvals")?.textContent.includes("继续工作流"))throw Error("resume");
      await click("检查历史资料");await click("迁移并检查");await wait();
      if(ops.at(-1).action!=="migrateEvidence"||!document.querySelector(".qh-approvals").textContent.includes("无待迁移"))throw Error("migration");
      await click("继续工作流");
      if(![...document.querySelectorAll("textarea")].some(el=>el.value.includes("已批准的下一步")))throw Error("prefill");
      document.body.dataset.outcome="passed";
    }catch(e){document.body.textContent=e.stack+" "+document.querySelector("#notice")?.textContent;}
  </script>`);
});

test("Web 青禾教师画像、资产入库与复用、平行班派生",{skip:!process.env.DSH_TEST_CHROME},async t=>{
  await chromeFixture(t,`<script type="module">
    const base={title:"课文",body:"单元教学",version:1,taskId:"u",parts:[{id:"g",text:"理解",goals:[]}],inputs:[],citations:[],memories:[],locked:[],issues:[]};
    const unit={...base,id:"unit",kind:"unit",lessons:["第一课"]};
    const plan={...base,id:"plan:1:default",kind:"plan",taskId:"t"};
    const view={state:{revision:1,scope:{subject:"语文"},classes:[{name:"一班",id:"c",term:"秋",profile:"先朗读"}],
      evidence:[{id:"e",documentId:"教材",page:"1",quote:"朗读"}],
      tasks:[{id:"u",minutes:45,lesson:null},{id:"t",minutes:45,lesson:1}],
      nodes:[unit,plan].map(current=>({current,id:current.id,stale:[]}))},
      resources:{preferences:[],enabled:true,assets:[],conditions:[]},history:[],impacts:[]};
    const replies={"/config":{projectsEnabled:true},"/auth/session":{authenticated:true,csrfToken:"test"},
      "/api/v1/me":{uid:"alice",tenantId:"t"},"/api/v1/studio":{canPublish:false,items:[]},
      "/api/v1/definitions":{items:[{id:"qh",version:1,kind:"workflow",name:"备课",tools:["teaching.design"]}]},
      "/api/v1/projects?limit=20":{items:[{name:"项目",id:"p",revision:1,workspaceId:"w"}]}};
    const ops=[];
    window.fetch=async(path,init={})=>{
      if(path==="/api/v1/projects/p/teaching"){
        if(init.body){
          const op=JSON.parse(init.body);
          if(op.revision!==view.state.revision)throw Error("revision");
          ops.push(op);
          view.state.revision++;
          if(op.action==="preference")view.resources.preferences.push({...op,id:"k",version:1});
          if(op.action==="saveAsset")view.resources.assets.push({...op,archived:false,favorite:false,id:"a",version:1,kind:"unit",createdAt:new Date().toISOString()});
        }
        return Response.json(view);
      }
      if(path.endsWith("/assets/a/versions/1"))return Response.json({info:view.resources.assets[0],content:unit});
      return Response.json(replies[path]??{items:[]});
    };
    const wait=()=>new Promise(resolve=>setTimeout(resolve,70));
    const click=async text=>{
      const b=[...document.querySelectorAll("button,summary")].find(b=>b.textContent.includes(text));
      if(!b)throw Error(text);
      b.click();await wait();
      const confirm=document.querySelector("dialog[open] .primary");
      if(confirm){confirm.click();await wait();}
    };
    const fill=(name,value)=>[...document.querySelectorAll(".qh label")].find(el=>el.textContent.includes(name)).querySelector("input").value=value;
    try{
      await import("/app.mjs");
      await click("个人项目");await click("进入项目");await click("青禾备课");
      await click("教师画像");fill("偏好名称","课堂");fill("偏好内容","启发式");await click("保存偏好");
      if(!document.querySelector(".qh-library").textContent.includes("启发式"))throw Error("profile");
      await click("保存为教学资产");await click("确认入库");await click("教学资产库");await click("预览与复用");
      document.querySelector(".qh-library .qh-choice input").click();await click("复用为草稿");
      await click("平行班派生");document.querySelector(".qh-library .qh-choice input").click();fill("达标要求","掌握三段");await click("生成平行班草稿");
      if(ops.map(o=>o.action).join()!=="preference,saveAsset,reuseAsset,derive"||ops[2].citations[0]!=="e"||
        ops[3].targets[0].standard!=="掌握三段"||ops[3].plan.id!==plan.id)throw Error(JSON.stringify(ops));
      document.body.dataset.outcome="passed";
    }catch(e){document.body.textContent=e.stack+" "+document.querySelector("#notice")?.textContent;}
  </script>`);
});

test("Web 青禾会话卡片选择片段、定位地图、切换视图与发布",{skip:!process.env.DSH_TEST_CHROME},async t=>{
  await chromeFixture(t,`<script type="module">
    const session={id:"s",projectId:"p",workspaceId:"ws",title:"备课对话",agentDefinitionId:"qh",agentDefinitionVersion:1};
    const common={taskId:"u",kind:"unit",title:"单元",id:"unit",body:"教学目标",inputs:[],citations:[],issues:[],memories:[],locked:[],version:4,lessons:["第一课"]};
    const parts=["甲","乙"].map((id,i)=>({id:"p"+i,text:id,goals:["g"]}));
    const base={...common,kind:"lesson",id:"lesson:1",title:"采访活动",version:3,taskId:"t",parts,lessons:undefined,inputs:[{id:"unit",version:1}]};
    const child={id:base.id,current:base,stale:[{id:"unit",version:4,parts:["p0","p1"]}],
      draft:{...base,version:5,inputs:[{id:"unit",version:4}],sourceTurnId:"m",sync:{changed:["p0","p1"],retained:[]},
        parts:parts.map(p=>({...p,text:p.text+"新"}))}};
    const view={state:{revision:5,scope:{unit:"单元"},evidence:[],classes:[],tasks:[{id:"u",lesson:null,minutes:45},{id:"t",lesson:1,minutes:45}],
      nodes:[{id:"unit",current:{...common,parts:[{id:"g",text:"目标",goals:[]}]},stale:[]},child]},impacts:[],history:[]};
    const replies={"/config":{projectsEnabled:true},"/auth/session":{authenticated:true,csrfToken:"test"},
      "/api/v1/me":{uid:"a",tenantId:"t"},"/api/v1/studio":{canPublish:false,items:[]},
      "/api/v1/definitions":{items:[{id:"qh",version:1,kind:"workflow",name:"备课",tools:["teaching.design"]}]},
      "/api/v1/projects/p":{id:"p",name:"项目",workspaceId:"ws"},
      "/api/v1/sessions?limit=20":{items:[session]},
      "/api/v1/sessions/s/history?limit=100":{items:[{id:"m",role:"user",content:"请同步"},{id:"a",replyToMessageId:"m",role:"assistant",content:"请确认"}]}};
    window.fetch=async(path,init={})=>{
      if(path==="/api/v1/projects/p/teaching"){
        if(init.body){
          const op=JSON.parse(init.body);
          if(op.id!==child.id||op.revision!==view.state.revision||op.version!==child.draft.version)throw Error("wrong version");
          if(op.action==="selectParts"&&op.parts.join()==="p1"){
            child.draft.parts[0]=parts[0];child.draft.sync={changed:["p1"],retained:["p0"]};child.draft.version=6;
          }
          if(op.action==="publish"){child.current=child.draft;delete child.draft;child.stale=[];}
          view.state.revision++;
        }
        return Response.json(view);
      }
      return Response.json(replies[path]??{items:[]});
    };
    const wait=()=>new Promise(resolve=>setTimeout(resolve,80));
    async function click(label,selector="button"){
      const n=[...document.querySelectorAll(selector)].find(el=>el.textContent.includes(label));
      if(!n)throw Error("missing "+label+" "+document.querySelector("#notice").textContent);
      n.click();await wait();
    }
    try{
      await import("/app.mjs");
      await click("备课对话",".recent");
      const card=document.querySelector(".message.assistant .qh-chat-card");
      if(!card)throw Error("card");
      card.querySelector("input").click();
      if(!card.querySelector(".primary").disabled)throw Error("unsafe publish");
      await click("仅保留勾选");await click("确认","dialog .primary");
      if(child.draft.version!==6||child.draft.parts[0].text!=="甲")throw Error("selection");
      await click("在地图中查看");
      if(document.querySelectorAll(".qh-node").length!==2||!document.querySelector(".qh-stage path")||
        !document.querySelector('.qh-node[aria-pressed="true"]').textContent.includes("采访"))throw Error("map");
      await click("＋");await click("单元",".qh-node");
      if(!document.querySelector(".qh-detail").textContent.includes("下游 1"))throw Error("edges");
      await click("待同步 1");await click("确认并发布");await click("确认","dialog .primary");
      if(child.draft||child.stale.length)throw Error("publish");
      await click("产物列表");await click("教学地图");await click("围绕此节点对话");
      if(!document.querySelector("#message-input")?.value.includes("核对依据"))throw Error("context");
      document.body.dataset.outcome="passed";
    }catch(e){document.body.dataset.outcome=e.message;}
  </script>`);
});

test("Web 青禾配置依赖、角色、自定义字段并发布版本",{skip:!process.env.DSH_TEST_CHROME},async t=>{
  const agent=JSON.parse(await readFile(new URL("../dsh-agent-catalog/definitions/qinghe-teaching.v2.json",import.meta.url),"utf8"));
  agent.skillLibrary={mode:"selected",skills:[{id:"guide",version:3}]};
  const fixture=`<script type="module">
    const agent=${JSON.stringify(agent)};
    const replies={
      "/auth/session":{authenticated:true,csrfToken:"test"},"/api/v1/me":{uid:"alice",tenantId:"team"},
      "/api/v1/studio":{canPublish:true,enabled:true,items:[]},
      "/api/v1/skills":{enabled:true,items:[{name:"导学",id:"guide",version:3,active:true,visibility:"tenant"}]},
      "/api/v1/definitions":{items:[{...agent,application:true,kind:"workflow"}]},
      "/api/v1/definitions/qinghe-teaching/versions/2":agent
    };
    let payload;
    window.fetch=async(path,init={})=>{
      if(path==="/api/v1/studio/agents"){payload=JSON.parse(init.body);return Response.json({...payload,version:1});}
      return Response.json(replies[path]??{items:[]});
    };
    const wait=()=>new Promise(resolve=>setTimeout(resolve,60));
    const find=(selector,label)=>[...document.querySelectorAll(selector)].find(el=>el.textContent.includes(label));
    const click=async label=>{
      const item=find("button",label);if(!item)throw Error("missing "+label);
      item.click();await wait();
    };
    function set(label,value){
      const input=find("label.field",label)?.querySelector("input")??document.querySelector('[aria-label="'+label+'"]');
      if(!input)throw Error("no field "+label);
      input.value=value;input.dispatchEvent(new Event("input",{bubbles:true}));
    }
    try{
      await import("/app.mjs");
      await click("工作流");await click("查看 / 自定义");
      set("唯一标识","lesson");set("默认分钟数","35");
      document.querySelector('[aria-label="模板推荐技能"]').value="guide";
      await click("+ 导学案");
      set("新产物标识","notes");set("新产物名称","记录");
      await click("+ 添加产物");
      const article=()=>{
        const el=find(".app-card summary","记录");
        if(!el)throw Error("Missing notes "+[...document.querySelectorAll(".app-card summary")].map(n=>n.textContent).join("/"));
        return el.parentNode;
      };
      article().querySelector("button").click();await wait();
      set("字段标识","author");set("字段名称","记录人");
      [...article().querySelectorAll("label.check")].find(el=>el.textContent.includes("单独复核")).click();await wait();
      const role=find(".app-card summary","课时设计");
      role.click();await wait();
      [...role.parentNode.querySelectorAll("label.check")].find(el=>el.textContent.includes("保存草稿后暂停待审")).click();await wait();
      [...role.parentNode.querySelectorAll("label.check")].find(el=>el.textContent==="记录").click();await wait();
      await click("发布 v1");
      if(!document.querySelector("dialog[open]"))throw Error(document.querySelector("#notice").textContent||"no confirm");
      document.querySelector("dialog[open] .primary").click();await wait();
      if(!payload.workflow.steps[3].access.pauseAfterDraft)throw Error("pause binding");
      if(payload.application.objects.find(o=>o.id==="worksheet")?.skillId!=="guide"||
        !payload.workflow.steps[3].access.writes.includes("worksheet"))throw Error("skill binding");
      const added=payload.application.objects.at(-1);
      if(payload.application.defaultMinutes!==35||!added.review||added.fields[0].key!=="author"||
         !payload.workflow.steps[3].access.writes.includes("notes")||agent.application.objects.length!==7)throw Error("snapshot");
      document.body.dataset.outcome="passed";
    }catch(e){document.body.dataset.outcome=e.message;}
  </script>`;
  await chromeFixture(t,fixture);
});

for(const dynamic of [false,true]) test("Web 青禾核验教材、创建任务并携带任务编号开始会话 · "+(dynamic?"应用":"兼容"),{skip:!process.env.DSH_TEST_CHROME},async t=>{
  await chromeFixture(t,`<script type="module">
    const dynamic=${dynamic};
    const view= {state:{revision:0,nodes:[],evidence:[],classes:[],tasks:[]},impacts:[],history:[]};
    const replies={
      "/auth/session":{authenticated:true,csrfToken:"test"},"/api/v1/me":{uid:"alice",tenantId:"team"},
      "/api/v1/studio":{canPublish:false,enabled:false,items:[]},"/api/v1/definitions":{items:[
        ...(dynamic?[{id:"tenant-custom",version:4,application:true,name:"自定义流程",kind:"workflow",tools:["teaching.design"],description:"测试"}]:[]),
        {id:"qinghe-teaching",version:1,name:"青禾备课助手",kind:"workflow",tools:["teaching.design"],description:"测试"}]},
      "/api/v1/projects?limit=20":{items:[{name:"单元A",id:"p1",revision:1,workspaceId:"w1"}]}
    };
    replies["/config"]={projectsEnabled:true};
    let sent;
    window.fetch=async(path,init={})=>{
      if(path==="/api/v1/projects/p1/teaching"){
        if(init.body){
          const op=JSON.parse(init.body);
          if(op.action==="scope"){
            view.state.scope=op.scope;
            if(dynamic && op.definition?.id==="tenant-custom" && op.definition.version===4 && !op.policy)
              view.state.application={definition:op.definition,policy:{defaultMinutes:35,objects:[
                {id:"unit",label:"学习单元",parents:[],fields:[{key:"level",label:"层级",type:"number",required:true}],review:true}]}};
          }
          if(op.action==="verify"){view.state.scope=op.scope;view.state.evidence=op.evidence;}
          if(op.action==="task"){
            view.state.tasks.push({...op,id:"task1"});
            const draft={id:"unit",title:"采访单元",body:"语言实践",kind:"unit",taskId:"task1",
              lessons:["导入","准备","采访","记录","展示"],version:4,locked:[],inputs:[],issues:[],
              citations:[],memories:[],parts:[{id:"goal1",text:"开展采访",goals:[]}]};
            if(dynamic)draft.values={level:1};
            view.state.nodes=[{id:"unit",draft,stale:[]}];
          }
          if(op.action==="draft")Object.assign(view.state.nodes[0].draft,op.draft);
          if(op.action==="review")view.state.nodes[0].reviewedVersion=op.version;
          if(op.action==="publish"){
            const n=view.state.nodes[0];
            n.current={...n.draft,approvedAt:"2026-11-01T00:00:00Z"};delete n.draft;
            view.history=[{revision:4,action:"publish",title:n.current.title,at:n.current.approvedAt}];
          }
          view.state.revision++;
        }
        return Response.json(view);
      }
      if(path==="/api/v1/projects/p1/teaching/history/4")return Response.json(view.state.nodes[0].current);
      if(path==="/api/v1/sessions/start"){sent=JSON.parse(init.body);return Response.json({},{status:503});}
      if(path.startsWith("/api/v1/projects?"))return Response.json(replies["/api/v1/projects?limit=20"]);
      return Response.json(replies[path]??{items:[]});
    };
    const wait=()=>new Promise(resolve=>setTimeout(resolve,80));
    const click=async label=>{
      const item=[...document.querySelectorAll("button")].find(n=>n.textContent.includes(label));
      if(!item)throw Error("Missing "+label+" "+document.body.innerText.slice(-200));
      item.click();await wait();
    };
    try {
      await import("/app.mjs");
      await click("个人项目");await click("进入项目");await click("青禾备课");
      const fill=()=>{for(const el of document.querySelectorAll(".qh input:not([type=file]),.qh textarea"))if(!el.closest("label")?.textContent.includes("课时编号"))el.value="测试";};
      fill();await click("仅绑定范围");
      document.querySelector("dialog[open] .primary").click();await wait();
      if(!view.state.scope || view.state.evidence.length || !document.querySelector(".qh").textContent.includes("已绑定范围"))throw Error("missing empty scope");
      fill();
      await click("确认资料与范围");
      document.querySelector("dialog[open] .primary").click();await wait();
      const transfer=new DataTransfer();
      const scope=view.state.scope;
      const batch={scope,evidence:[{scope,documentId:"教材",version:"1",page:"8",quote:"批量原文"}]};
      transfer.items.add(new File([JSON.stringify(batch)],"unit.json",{type:"application/json"}));
      document.querySelector(".qh input[type=file]").files=transfer.files;
      await click("预览本批");
      if(!document.querySelector(".qh").textContent.includes("批量原文"))throw Error("missing preview");
      await click("核验并导入本批");
      document.querySelector("dialog[open] .primary").click();await wait();
      if(view.state.evidence[0].quote!=="批量原文")throw Error("missing evidence");
      await click("创建任务");
      if(dynamic){
        if(view.state.tasks[0].minutes!==35)throw Error("minutes");
        await click("编辑");
        document.querySelector(".qh-edit input[type=number]").value="0";
        await click("保存草稿");
        if(view.state.nodes[0].draft.values.level!==0)throw Error("field");
        await click("复核此版本");
        document.querySelector("dialog[open] .primary").click();await wait();
      }
      await click("确认并发布");
      document.querySelector("dialog[open] .primary").click();await wait();
      if(document.querySelectorAll(".qh details.qh-entry").length!==5)throw Error("missing lessons");
      await click("v4 ·");
      if(![...document.querySelectorAll(".qh-content")].some(n=>n.textContent.includes("goal1 · 开展采访")))throw Error("missing history");
      await click("开始备课");
      const text=document.querySelector("main textarea");text.value="请生成单元";text.dispatchEvent(new Event("input"));
      await click("发送");
      if(dynamic && sent?.definition?.version!==4)throw Error("version");
      if(sent?.taskId!=="task1"||sent.projectId!=="p1")throw Error("missing task");
      document.body.dataset.outcome="passed";
    }catch(e){document.body.dataset.outcome=e.message;}
  </script>`);
});
