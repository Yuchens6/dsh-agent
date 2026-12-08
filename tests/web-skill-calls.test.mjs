import test from "node:test";
import assert from "node:assert/strict";
import {mountSkillCalls,skillCallSummary} from "../dsh-agent-web/public/skill-calls.mjs";
class Element {
  constructor(tag,attrs={},...children){this.tag=tag;this.attrs=attrs;this.childNodes=[];this.events={};this.parent=null;this.append(...children);}
  append(...items){for(const item of items.flat(Infinity)){if(item==null)continue;if(item instanceof Element)item.parent=this;this.childNodes.push(item);}}
  replaceChildren(...items){for(const item of this.childNodes)if(item instanceof Element)item.parent=null;this.childNodes=[];this.append(...items);}
  get isConnected(){return this.tag==="root"||!!this.parent?.isConnected;}
  addEventListener(event,callback){this.events[event]=callback;}
}
const $=(...args)=>new Element(...args),button=(text,action)=>Object.assign($("button",{},text),{action});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const find=(node,tag)=>[node,...node.childNodes.filter(v=>v instanceof Element).flatMap(v=>find(v,"*"))].filter(v=>tag==="*"||v.tag===tag);
const call={id:"a",name:"<script>danger</script>",version:2,operation:"load",trigger:"user",status:"succeeded",durationMs:4,startedAt:new Date().toISOString(),completedAt:null,attempt:1,stepId:"review",skillId:"library-id",source:"library"};
test("技能调用界面：状态、手动触发、版本与耗时明确，不将未确认显示为成功",()=>{
  assert.match(skillCallSummary(call),/v2.*用户显式调用.*成功.*4 ms/);
  const summary=skillCallSummary({...call,status:"interrupted",durationMs:null});assert.match(summary,/结果未确认.*耗时未知/);assert.doesNotMatch(summary,/成功/);
});
test("技能调用界面：运行选择、迟到响应、空历史与正文按文字渲染",async()=>{
  const root=$("root"),requests=[];let delayed;
  const api=async path=>{requests.push(path);if(path.startsWith("/runs?"))return{items:[{id:"old"}],nextCursor:null};if(path.includes("/late/"))return new Promise(resolve=>{delayed=resolve;});return{items:[call],nextCursor:null};};
  const controller=mountSkillCalls(root,{$,button,api,sessionId:"session",currentRunId:"active"});await tick();
  assert.ok(requests.includes("/runs/active/skills?limit=20"));assert.equal(find(root,"script").length,0);assert.match(find(root,"strong")[0].childNodes[0],/<script>/);
  const select=find(root,"select")[0];select.value="old";select.events.change();await tick();await controller.refresh("active");assert.equal(requests.at(-1),"/runs/old/skills?limit=20");
  select.value="late";select.events.change();await tick();root.replaceChildren();delayed({items:[call],nextCursor:null});await tick();assert.equal(root.childNodes.length,0);
  const empty=$("root"),emptyRequests=[];mountSkillCalls(empty,{$,button,api:async path=>{emptyRequests.push(path);return{items:[],nextCursor:null};},sessionId:"session"});await tick();
  assert.ok(emptyRequests.every(path=>!path.includes("/skills")));
});
