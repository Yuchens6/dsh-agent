import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {ExecutionInput} from "@dsh-agent/contracts";
import {deepseekProvider,deepseekMessagesBaseUrl} from "../dsh-agent-runtime-dsh/src/provider.js";
import {runEngine} from "../dsh-agent-runtime-dsh/src/engine.js";
import {definition} from "./workspace-catalog-helpers.js";
import {messagesEncoder} from "./messages-fixture.js";

test("官方模型接口：旧根地址映射到原生 Messages 路径，真实适配器发送正确鉴权",async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});let calls=0;
  globalThis.fetch=async(url,init)=>{
    calls++;assert.equal(String(url),"https://api.deepseek.com/anthropic/v1/messages");
    assert.equal(new Headers(init?.headers).get("x-api-key"),"test-key");
    const text=messagesEncoder()([{choices:[{delta:{content:"endpoint-ok"},finish_reason:null}]},{choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:1,completion_tokens:1}}].map(v=>"data: "+JSON.stringify(v)+"\n\n").join(""));
    return new Response(text,{headers:{"content-type":"text/event-stream"}});
  };
  const sessionId=randomUUID(),messageId=randomUUID();
  const input=ExecutionInput.parse({runId:randomUUID(),capturedAt:new Date().toISOString(),definition:{...definition,tools:[],skills:[]},context:{sessionId,messageId,binding:{workspaceId:randomUUID(),agentDefinitionId:definition.id,agentDefinitionVersion:1},truncated:false,messages:[{id:messageId,sessionId,role:"user",content:"Reply endpoint-ok",createdAt:new Date().toISOString()}]}});
  for(const origin of ["https://api.deepseek.com","https://api.deepseek.com/v1","https://api.deepseek.com/anthropic"]){
    assert.equal(await runEngine(input,deepseekProvider("test-key",origin),async()=>{throw Error();},AbortSignal.timeout(5000),1),"endpoint-ok");
  }
  assert.equal(calls,3);
  assert.equal(deepseekMessagesBaseUrl("http://127.0.0.1:1234/custom"),"http://127.0.0.1:1234/custom");
  assert.throws(()=>deepseekMessagesBaseUrl("https://user:pass@api.deepseek.com"));
});
