import { z } from "zod";
import { SignJWT } from "jose";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { observedFetch as fetch, flushTelemetry } from "@dsh-agent/observability";
import { FileSummaryClaim, FileSummaryFinish, type ModelCallReport } from "@dsh-agent/contracts";
import { deepseekProvider } from "./provider.js";
import { discoverModelCatalog } from "./model-catalog.js";
import { serviceOrigin } from "./client.js";
import { summarizeFile } from "./file-summary.js";
const env=z.object({WORKSPACE_URL:z.url(),RUNTIME_WORKSPACE_SUMMARY_SECRET:z.string().min(32),DEEPSEEK_API_KEY:z.string().min(1),
  DEEPSEEK_BASE_URL:z.url().default("https://api.deepseek.com"),FILE_SUMMARY_MODEL:z.string().min(1),
  FILE_SUMMARY_CONCURRENCY:z.coerce.number().int().min(1).max(4).default(1),
  FILE_SUMMARY_MAX_OUTPUT_TOKENS:z.coerce.number().int().min(1024).max(393216).default(8192)}).parse(process.env);
const origin=serviceOrigin(env.WORKSPACE_URL),base=serviceOrigin(env.DEEPSEEK_BASE_URL);
if(base.protocol!=="https:")throw new Error("Summary model requires HTTPS");
const models=await discoverModelCatalog(env.DEEPSEEK_API_KEY,base.href);
if(!models.some(m=>m.id===env.FILE_SUMMARY_MODEL))throw new Error("Summary model unavailable in provider catalog");
const key=new TextEncoder().encode(env.RUNTIME_WORKSPACE_SUMMARY_SECRET),stop=new AbortController();
process.once("SIGINT",()=>stop.abort());process.once("SIGTERM",()=>stop.abort());
async function post(path:string,body:unknown,signal?:AbortSignal){
  const token=await new SignJWT({}).setProtectedHeader({alg:"HS256"}).setIssuer("dsh-agent-file-summary").setAudience("dsh-agent-workspace-summary").setIssuedAt().setExpirationTime("30s").sign(key);
  const res=await fetch(new URL("/summary/v1/"+path,origin),{method:"POST",redirect:"error",signal:AbortSignal.any([AbortSignal.timeout(10000),...(signal?[signal]:[])]),
    headers:{authorization:"Bearer "+token,"content-type":"application/json","x-request-id":randomUUID()},body:JSON.stringify(body)});
  if(!res.ok){await res.body?.cancel();throw new Error("Summary service unavailable");}
  const reader=res.body!.getReader(),parts:Uint8Array[]=[];let bytes=0;
  try{while(true){const p=await reader.read();if(p.done)break;bytes+=p.value.byteLength;if(bytes>512*1024)throw new Error("Response too large");parts.push(p.value);}}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}
async function worker(){
  const adapter=deepseekProvider(env.DEEPSEEK_API_KEY,base.href,{maxRetries:1},models);
  while(!stop.signal.aborted){
    try{
      const {job}=FileSummaryClaim.parse(await post("claim",{},stop.signal));
      if(job){
        const usage:ModelCallReport[]=[];let text:string|undefined;
        try{text=await summarizeFile(job,adapter,env.FILE_SUMMARY_MODEL,AbortSignal.any([stop.signal,AbortSignal.timeout(90000)]),async report=>{usage.push(report);},env.FILE_SUMMARY_MAX_OUTPUT_TOKENS);}
        catch{/* Persist a failed attempt, without leaking content or provider errors. */}
        const finish=FileSummaryFinish.parse({workspaceId:job.workspaceId,path:job.path,version:job.version,leaseId:job.leaseId,state:text?"ready":"failed",...(text?{text}:{}),model:env.FILE_SUMMARY_MODEL,usage});
        // Retry the completion acknowledgement, not the model call, while the lease is still valid.
        let acknowledged:unknown;
        try{acknowledged=await post("finish",finish);}catch{acknowledged=await post("finish",finish);}
        const ack=z.object({accepted:z.boolean()}).strict().parse(acknowledged);
        console.log(JSON.stringify({event:"file-summary.finished",leaseId:job.leaseId,state:ack.accepted?finish.state:"discarded"}));continue;
      }
    }catch{if(!stop.signal.aborted)console.warn("File summary task/service failed; durable queue retained");}
    await delay(3000,undefined,{signal:stop.signal}).catch(()=>{});
  }
}
try{await Promise.all(Array.from({length:env.FILE_SUMMARY_CONCURRENCY},worker));}finally{await flushTelemetry();}
