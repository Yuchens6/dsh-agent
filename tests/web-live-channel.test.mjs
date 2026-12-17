import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { watchRun } from "../dsh-agent-web/public/watch-run.mjs";

test("healthy SSE suppresses 3s polling, coalesces panel hints and renews without reconnecting", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const controller = new AbortController();
  const run = {id:"r",sessionId:"s",messageId:"m",attempt:1,state:"running"};
  const state = {runId:"r",session:{id:"s"},pending:{id:"m"},messages:[],running:true};
  const requests = [], panels = [], failures = [];
  let sink, renewals=0, opened=0;
  const api = async path => {
    requests.push(path);
    if (path.endsWith("/subscription")) return {token:"fresh"};
    if (path.endsWith("/workflow")) return {steps:[]};
    return run;
  };
  t.mock.method(globalThis,"fetch",async (path,options) => {
    if (path.endsWith("/renew")) {
      assert.equal(options.headers["x-stream-id"],"stream");
      assert.equal(options.headers["x-csrf-token"],"csrf");
      renewals++;
      return Response.json({ok:true});
    }
    opened++;
    const stream = new ReadableStream({ start(c){sink=c;} });
    return new Response(stream,{headers:{"x-stream-id":"stream"}});
  });
  watchRun({initial:run,controller,current:()=>true,state,api,csrf:()=>"csrf",
    updateChat(){},render(){},safely:fn=>fn().catch(err=>failures.push(err)),refreshPanels:(id,panel)=>panels.push(panel)});
  await setImmediate();
  const send = (eventType,payload,eventId) => {
    const event = {sessionId:"s",eventType,eventId,payload:{runId:"r",messageId:"m",attempt:1,...payload}};
    sink.enqueue(new TextEncoder().encode("data: "+JSON.stringify(event)+"\n\n"));
  };
  for(let i=1;i<=5;i++)send("run.panel.changed.v1",{panel:"skills"},"skill"+i);
  send("run.output.preview.v2",{sequence:1,offset:0,checkpoint:true,call:1,text:"正文"},"text");
  await setImmediate();
  t.mock.timers.tick(15000);
  await setImmediate();
  assert.equal(requests.filter(path=>path==="/runs/r").length,1);
  assert.deepEqual(panels,[undefined,"skills"]);
  assert.equal(state.preview,"正文");
  t.mock.timers.tick(29500);
  await setImmediate();
  assert.equal(renewals,1);
  assert.equal(opened,1);
  send("run.output.snapshot.v1",{text:"最终结果"},"snapshot");
  send("run.completed.v1",{},"done");
  await setImmediate();
  assert.equal(state.messages[0].content,"最终结果");
  assert.equal(controller.signal.aborted,true);
  assert.deepEqual(failures,[]);
});

test("首个事件只有终态时按运行详情核对消息，历史任务不会被误认", async t => {
  const state = {session:{id:"s"},pending:{id:"m"},messages:[],running:true};
  const controller = new AbortController();
  const api = async path => {
    if (path.endsWith("/subscription")) return {token:"fresh"};
    if (path.endsWith("/workflow")) return {steps:[]};
    if (path.startsWith("/runs?")) return {items:[]};
    const id = path.split("/").at(-1);
    return {id,sessionId:"s",messageId:id==="r"?"m":"old",attempt:1,state:"succeeded",output:id};
  };
  let sink;
  t.mock.method(globalThis,"fetch",async () => new Response(new ReadableStream({start(c){sink=c;}})));
  watchRun({controller,current:()=>true,state,api,csrf:()=>"csrf",
    updateChat(){},render(){},safely:fn=>fn(),refreshPanels(){}});
  await setImmediate();
  for(const id of ["old","r"]) {
    const event = {eventType:"run.completed.v1",sessionId:"s",payload:{runId:id}};
    sink.enqueue(new TextEncoder().encode("data: "+JSON.stringify(event)+"\n\n"));
    await setImmediate();
    if (id==="old") assert.equal(state.running,true);
  }
  assert.equal(state.runId,"r");
  assert.equal(state.messages.length,1);
  assert.equal(state.messages[0].content,"r");
  sink.close();
});
