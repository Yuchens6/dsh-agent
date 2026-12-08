import test from "node:test";
import assert from "node:assert/strict";
import { mountFileChanges, diffDescription } from "../dsh-agent-web/public/file-changes.mjs";

// Minimal DOM adapter to exercise selection, stale responses and text-only rendering without a browser dependency.
class Element {
  constructor(tag, attrs = {}, ...children) { this.tag=tag;this.attrs=attrs;this.childNodes=[];this.dataset={};this.events={};this.value="";this.textContent="";this.parent=null;this.append(...children); }
  append(...items) { for(const item of items.flat(Infinity)){if(item==null)continue;if(item instanceof Element)item.parent=this;this.childNodes.push(item);} }
  replaceChildren(...items) { for(const node of this.childNodes)if(node instanceof Element)node.parent=null;this.childNodes=[];this.append(...items); }
  get isConnected() { return this.tag==="root" || !!this.parent?.isConnected; }
  addEventListener(name,callback){this.events[name]=callback;}
}
const $=(...args)=>new Element(...args);
const button=(label,action)=>{const el=$("button",{},label);el.action=action;return el;};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const find=(node,predicate)=>[node,...node.childNodes.filter(x=>x instanceof Element).flatMap(x=>find(x,()=>true))].filter(predicate);
const item=(id)=>({id,path:"<script>alert(1)</script>.txt",source:"agent",runId:"run-b",attempt:1,kind:"added",beforeBytes:0,afterBytes:7,createdAt:new Date().toISOString(),beforeVersion:null,afterVersion:"v1",diffStatus:"text"});

test("变更界面：等待运行时不查全工作区，自动跟随新运行，手动选择历史后保留",async()=>{
  const root=$("root"),requests=[];
  const api=async path=>{requests.push(path);if(path.startsWith("/runs"))return{items:[{id:"run-a",state:"succeeded"}],nextCursor:null};return{items:[],nextCursor:null};};
  const panel=mountFileChanges(root,{$,button,api,sessionId:"session",workspaceId:"workspace"});await tick();
  await panel.refresh("run-b");
  assert.ok(requests.some(x=>x.includes("runId=run-b")));
  assert.ok(requests.filter(x=>x.includes("/changes?")).every(x=>x.includes("runId=")));
  const select=find(root,x=>x.tag==="select")[0];select.value="run-a";select.events.change();await tick();
  await panel.refresh("run-b");assert.ok(requests.at(-1).includes("runId=run-a"));
});

test("变更界面：行内容作为文字渲染，过期和截断明确提示，卸载后丢弃迟到响应",async()=>{
  const root=$("root"),change=item("change");let resolveDetail;
  const api=async path=>path.endsWith("/change")?new Promise(resolve=>{resolveDetail=resolve;}):{items:[change],nextCursor:null};
  mountFileChanges(root,{$,button,api,workspaceId:"workspace"});await tick();
  const open=find(root,x=>x.tag==="button"&&x.childNodes[0]==="查看 / 收起差异")[0];
  const pending=open.action();await tick();
  const diff={change,lines:[{kind:"added",oldLine:null,newLine:1,text:"<img src=x onerror=alert(1)>",noNewline:true}],addedLines:1,removedLines:0,algorithm:"lcs",truncated:false};
  resolveDetail(diff);await pending;
  assert.equal(find(root,x=>x.tag==="img"||x.tag==="script").length,0);
  assert.ok(find(root,x=>x.attrs.class==="diff-text")[0].childNodes[0].includes("<img src=x"));
  assert.match(diffDescription({...diff,truncated:true}),/部分内容/);
  assert.match(diffDescription({...diff,change:{...change,diffStatus:"expired"}}),/已过期/);
  await open.action();const late=open.action();await tick();root.replaceChildren();resolveDetail(diff);await late;
  assert.equal(root.childNodes.length,0);
});

test("变更界面：没有已绑定工作区和运行时不发出未限定查询",async()=>{
  const root=$("root"),requests=[];
  mountFileChanges(root,{$,button,sessionId:"session",api:async path=>{requests.push(path);return path.startsWith("/sessions/")?{workspaceId:null}:{items:[],nextCursor:null};}});await tick();
  assert.ok(requests.every(x=>!x.includes("/changes")));
});

test("变更界面：生成文件提供下载，删除记录不提供下载",async()=>{
  const root=$("root");
  mountFileChanges(root,{$,button,workspaceId:"workspace",api:async()=>({items:[item("created"),{...item("deleted"),kind:"deleted",afterVersion:null,afterBytes:0}],nextCursor:null})});
  await tick();
  assert.equal(find(root,x=>x.tag==="button"&&x.childNodes[0]==="下载此版本").length,1);
  assert.equal(find(root,x=>x.tag==="span"&&x.childNodes[0]==="已删除，无文件可下载").length,1);
});
