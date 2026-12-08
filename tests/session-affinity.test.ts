import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { maintainSessionAffinity } from "../dsh-agent-runtime-dsh/src/session-affinity.js";

test("会话归属续租失败：在服务端到期前关闭本地写者并停止领取",async()=>{
  const stop=new AbortController(),ready=Promise.withResolvers<void>(),retired=Promise.withResolvers<void>();
  let ids=["session"],requests=0;const health:boolean[]=[],began=performance.now();
  const task=maintainSessionAffinity(async()=>{if(requests++===0)return {sessionIds:ids,ttlMs:10000};throw new Error("network down");},
    {sessionIds:()=>ids,retire:async removed=>{if(removed.length){ids=[];retired.resolve();}}},stop.signal,value=>{health.push(value);if(value)ready.resolve();});
  try{
    await ready.promise;
    await Promise.race([retired.promise,pause(9000).then(()=>{throw new Error("Local writer was not retired in time");})]);
    assert.ok(performance.now()-began<10000);assert.equal(health.at(-1),false);assert.ok(requests>1);
  }finally{stop.abort();await task;}
});

test("会话归属续租：拒绝的会话回收，续租期间新加入的会话不误删",async()=>{
  const stop=new AbortController(),done=Promise.withResolvers<void>();let ids=["old"],removed:string[]=[];
  const task=maintainSessionAffinity(async()=>{ids=["old","new"];return {sessionIds:[],ttlMs:30000};},
    {sessionIds:()=>[...ids],retire:async list=>{removed.push(...list);ids=ids.filter(id=>!list.includes(id));}},stop.signal,healthy=>{if(healthy)done.resolve();});
  try{await done.promise;assert.deepEqual(removed,["old"]);assert.deepEqual(ids,["new"]);}
  finally{stop.abort();await task;}
});
