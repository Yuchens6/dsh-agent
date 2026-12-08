import test from "node:test";
import assert from "node:assert/strict";
import {buildFileTree,mountFileTree,fileSummaryLabel} from "../dsh-agent-web/public/file-tree.mjs";
class Element{
  constructor(tag,attrs={},...children){this.tag=tag;this.attrs=attrs;this.childNodes=[];this.parent=null;this.events={};this.textContent="";this.open=attrs.open;this.append(...children);}
  append(...items){for(const item of items){if(item instanceof Element)item.parent=this;this.childNodes.push(item);}}
  replaceChildren(...items){for(const item of this.childNodes)if(item instanceof Element)item.parent=null;this.childNodes=[];this.append(...items);}
  get isConnected(){return this.tag==="root" || !!this.parent?.isConnected;}
  addEventListener(name,fn){this.events[name]=fn;}
}
const $=(...args)=>new Element(...args),button=(label,action)=>Object.assign($("button",{},label),{action});
const nodes=root=>[root,...root.childNodes.filter(x=>x instanceof Element).flatMap(nodes)];
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const file=(path,version="v1")=>({path,lastVersion:version,lastRunId:"run",updatedAt:"today",state:"current",current:{path,version,sizeBytes:1}});
test("文件树：目录层级、同名去重、文件与历史目录同名及安全名称",()=>{
  const tree=buildFileTree([file("a/b/c.md"),file("a/b/c.md","v2"),file("a.txt"),file("a"),file("__proto__/constructor.txt")]);
  assert.equal(tree.directories.find(x=>x.name==="a").directories[0].files[0].current.version,"v2");
  assert.equal(tree.files.length,2);assert.equal(tree.directories.find(x=>x.name==="__proto__").files[0].name,"constructor.txt");
});
test("文件树界面：会话限定、刷新、删除无下载、折叠状态及分页",async()=>{
  const root=$("root"),requests=[];
  const api=async url=>{requests.push(url);return{workspaceId:"workspace",items:url.includes("after=")?[file("z.md")]:
    [file("folder/<img>.txt"),{...file("gone.md"),state:"deleted",current:null}],nextCursor:url.includes("after=")?null:"gone.md"};};
  const ui=mountFileTree(root,{$,button,api,sessionId:"session"});await tick();
  assert.ok(requests.every(x=>x.startsWith("/sessions/session/files?")));
  assert.equal(nodes(root).filter(x=>x.tag==="button"&&x.childNodes[0]?.startsWith("📄 ")).length,1);
  assert.equal(nodes(root).filter(x=>x.tag==="img").length,0);
  const folder=nodes(root).find(x=>x.tag==="details");folder.open=false;folder.events.toggle();
  await nodes(root).find(x=>x.tag==="button"&&x.childNodes[0]==="加载更多文件").action();
  assert.equal(nodes(root).find(x=>x.tag==="details").open,false);
  assert.equal(nodes(root).filter(x=>x.tag==="button"&&x.childNodes[0]?.startsWith("📄 ")).length,2);
  await ui.refresh();assert.equal(requests.length,4);
});
test("文件树界面：草稿不发请求，切换会话后丢弃迟到结果",async()=>{
  const draft=$("root");mountFileTree(draft,{$,button,api:()=>assert.fail("draft must not request")});await tick();
  const root=$("root");let resolve;
  mountFileTree(root,{$,button,sessionId:"old-session",api:()=>new Promise(r=>{resolve=r;})});
  root.replaceChildren();resolve({workspaceId:"workspace",items:[file("private.txt")],nextCursor:null});await tick();
  assert.equal(root.childNodes.length,0);
});

test("文件树界面：只显示文件名和纯文本总结，刷新失败保留已有树",async()=>{
  const root=$("root");let fail=false;
  const api=async url=>{
    assert.ok(!url.includes("/file?"));
    if(fail)throw new Error("offline");
    return{workspaceId:"workspace",items:[{...file("a.txt"),summary:{state:"ready",text:"<img>这是一份测试报告。",partial:false}}],nextCursor:null};
  };
  const ui=mountFileTree(root,{$,button,api,sessionId:"session"});await tick();
  assert.ok(nodes(root).some(x=>x.attrs.class==="file-tree-summary"&&x.childNodes[0]==="<img>这是一份测试报告。"));
  assert.ok(nodes(root).every(x=>x.tag!=="img"&&x.tag!=="pre"&&x.childNodes[0]!=="预览"));
  fail=true;await ui.refresh();
  assert.equal(nodes(root).filter(x=>x.tag==="button"&&x.childNodes[0]?.startsWith("📄 ")).length,1);
  assert.ok(nodes(root).some(x=>x.textContent.includes("文件树加载失败")));
});
test("总结展示：等待、失败、部分提取与删除状态明确",()=>{
  const item=file("a.txt");assert.match(fileSummaryLabel(item),/等待/);
  assert.match(fileSummaryLabel({...item,summary:{state:"failed"}}),/失败/);
  assert.match(fileSummaryLabel({...item,summary:{state:"ready",text:"摘要",partial:true}}),/部分内容/);
  assert.equal(fileSummaryLabel({...item,current:null,summary:{state:"ready",text:"old"}}),"文件已删除。");
});
