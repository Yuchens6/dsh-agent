import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setImmediate as tick} from "node:timers/promises";
import {loadVisualModel,visualRequest} from "../dsh-agent-presentation/src/visual-model.js";
import {visualChannel,VISUAL_PREFIX} from "../dsh-agent-presentation/src/visual-channel.js";

const key="test-only-secret-do-not-log";
const config={model:"deepseek-v4-flash-vision-exp",apiKey:key,endpoint:"https://api.deepseek.com/chat/completions"};
const body=()=>({model:"platform-visual",temperature:0,messages:[{role:"system",content:"Review visible issues"},
  {role:"user",content:[{type:"text",text:"Slide 1"},{type:"image_url",image_url:{url:"data:image/jpeg;base64,YQ=="}}]}]});
test("PPTAgent 配置：读取独立文件、转换官方协议、错误不含密钥",async t=>{
  const root=await mkdtemp(join(tmpdir(),"ppt-visual-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const file=join(root,"model.env");
  assert.equal(await loadVisualModel(file),undefined);await assert.rejects(loadVisualModel(file,true),/unavailable/);
  const source=`MULTIMODAL_PROVIDER=deepseek-official\nMULTIMODAL_API_FORMAT=deepseek-messages\nMULTIMODAL_BASE_URL=https://api.deepseek.com/anthropic\nMULTIMODAL_MODEL=${config.model}\nMULTIMODAL_API_KEY=${key}\nMULTIMODAL_INPUT_MODALITIES=text,image\n`;
  await writeFile(file,source);assert.deepEqual(await loadVisualModel(file),config);
  for(const changed of [source.replace("/anthropic","/anthropic?secret="+key),source.replace("deepseek-official",key),source.replace("text,image","text"),source.replace(key,"")]){
    await writeFile(file,changed);await assert.rejects(loadVisualModel(file),error=>error instanceof Error&&!error.message.includes(key));
  }
});
test("PPTAgent 模型请求：服务端控制地址/模型/密钥，仅返回原生审核所需内容",async()=>{
  let calls=0;
  const request=visualRequest(config,async(url,init)=>{
    calls++;assert.equal(url,config.endpoint);assert.equal(init!.redirect,"error");
    assert.equal((init!.headers as Record<string,string>).authorization,"Bearer "+key);
    const data=JSON.parse(String(init!.body));assert.equal(data.model,config.model);assert.equal(data.messages[1].content[1].type,"image_url");
    return Response.json({choices:[{message:{content:'{"verdict":"pass","summary":"ok","issues":[]}'}}],debug:key});
  });
  const response=await request(body(),new AbortController().signal);assert.doesNotMatch(JSON.stringify(response),new RegExp(key));
  await assert.rejects(request({...body(),url:"http://localhost/secret"},new AbortController().signal),/Invalid/);
  const remote=body();remote.messages[1]!.content=[{type:"image_url",image_url:{url:"http://localhost/secret"}}] as any;
  await assert.rejects(request(remote,new AbortController().signal),/Invalid/);assert.equal(calls,1);
});
test("PPTAgent 模型请求：服务错误脱敏、响应上限、取消传递",async()=>{
  for(const response of [new Response(key,{status:401}),new Response("x".repeat(1024*1024+1)),Response.json({error:key})]){
    await assert.rejects(visualRequest(config,async()=>response)(body(),new AbortController().signal),error=>error instanceof Error&&error.message==="PPTAgent visual request failed");
  }
  const controller=new AbortController();controller.abort();
  await assert.rejects(visualRequest(config,async(_url,init)=>{assert.equal(init?.signal,controller.signal);throw Error(key);})(body(),controller.signal),/canceled/);
});
test("PPTAgent 审核通道：分段输入、单次回传、禁止并发和超页数调用",async()=>{
  const replies:string[]=[],signal=new AbortController().signal;let failed=0,calls=0;
  const consume=visualChannel(async()=>{calls++;return {choices:[]};},1,signal,line=>replies.push(line),()=>failed++);
  const line=Buffer.from(VISUAL_PREFIX+JSON.stringify(body())+"\n");consume(line.subarray(0,14));consume(line.subarray(14));await tick();
  assert.equal(calls,1);assert.deepEqual(replies,['{"choices":[]}\n']);assert.equal(failed,0);
  consume(line);assert.equal(failed,1);assert.equal(calls,1);
  let finish!:(value:unknown)=>void;let concurrentFailure=0;
  const parallel=visualChannel(()=>new Promise(resolve=>{finish=resolve;}),2,signal,()=>assert.fail("No reply after failure"),()=>concurrentFailure++);
  parallel(Buffer.concat([line,line]));assert.equal(concurrentFailure,1);finish({});await tick();
});
test("PPTAgent 审核通道：无配置、非法消息和超大消息均终止",()=>{
  for(const chunk of [Buffer.from(VISUAL_PREFIX+"{}\n"),Buffer.from(VISUAL_PREFIX+"invalid\n"),Buffer.alloc(12*1024*1024+1)]){
    let failed=0;visualChannel(undefined,1,new AbortController().signal,()=>assert.fail(),()=>failed++)(chunk);assert.equal(failed,1);
  }
});
