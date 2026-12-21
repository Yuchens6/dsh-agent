import { allowedTool } from "./memory.js";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { startOperation,recordDiagnostic } from "@dsh-agent/observability";
import { MODEL_OUTPUT_MAX_CHARS } from "@dsh-agent/contracts";
import { ChildMessage,Envelope } from "./protocol.js";
import { RuntimeError } from "./client.js";
import type { Executor } from "./worker.js";
import type { processExecutor } from "./executor.js";

type Config=Parameters<typeof processExecutor>[0]&{maxSessions:number;idleMs:number;maxRssBytes:number};
type Entry={child:ChildProcess;closed:Promise<void>;busy:boolean;used:number;timer?:ReturnType<typeof setTimeout>;turns:number;engineStarts?:number};

/** One bounded, lazily created child per hot conversation, with native DSH handles inside. */
export function residentExecutor(config:Config) {
  if(!config.sessionRoot || !Number.isInteger(config.maxSessions) || config.maxSessions<1 || config.maxSessions>128 ||
    !Number.isFinite(config.idleMs) || config.idleMs<1 || !Number.isFinite(config.maxRssBytes) || config.maxRssBytes<1)throw new Error("Invalid resident executor configuration");
  const entries=new Map<string,Entry>(),retiring=new Map<string,Promise<void>>();let closing=false,gate=Promise.resolve();
  function retire(id:string,entry:Entry):Promise<void>{
    const existing=retiring.get(id);if(existing)return existing;
    if(entries.get(id)===entry)entries.delete(id);
    clearTimeout(entry.timer);
    if(entry.child.connected)entry.child.send({kind:"dispose"},()=>{});
    const timer=setTimeout(()=>entry.child.kill("SIGKILL"),2000);timer.unref();
    const result=entry.closed.finally(()=>{clearTimeout(timer);retiring.delete(id);});
    retiring.set(id,result);return result;
  }
  async function acquire(id:string):Promise<Entry>{
    let release!:()=>void;const previous=gate;gate=new Promise<void>(resolve=>{release=resolve;});
    await previous;
    try{
      if(closing)throw new Error("Executor closed");
      await retiring.get(id);
      if(closing)throw new Error("Executor closed");
      let entry=entries.get(id);
      if(entry?.busy)throw new Error("Conversation already executing");
      if(!entry){
        if(entries.size>=config.maxSessions){
          const idle=[...entries].filter(([,e])=>!e.busy).sort((a,b)=>a[1].used-b[1].used)[0];
          if(!idle)throw new Error("Resident capacity exhausted");
          await retire(...idle);
        }
        const env:Record<string,string>={};
        for(const name of ["SystemRoot","WINDIR","TEMP","TMP","PATH","LANG","LC_ALL"])if(process.env[name])env[name]=process.env[name]!;
        const child=fork(fileURLToPath(new URL("../dist/child.js",import.meta.url)),[],{
          cwd:fileURLToPath(new URL("..",import.meta.url)),env,execArgv:["--max-old-space-size=1024"],
          windowsHide:true,stdio:["ignore","ignore","ignore","ipc"],serialization:"json",
        });
        const closed=new Promise<void>(resolve=>child.once("close",()=>{if(entries.get(id)?.child===child)entries.delete(id);resolve();}));
        child.on("error",()=>{});
        entry={child,closed,busy:false,used:performance.now(),turns:0};entries.set(id,entry);
      }
      entry.busy=true;clearTimeout(entry.timer);return entry;
    }finally{release();}
  }
  const execute:Executor=async(input,tool,signal,reportUsage=async()=>{},reportProgress=async()=>{})=>{
    signal.throwIfAborted();const id=input.context.sessionId,entry=await acquire(id),requestId=randomUUID();
    let recycle=false;
    try{
      return await new Promise<string>((resolve,reject)=>{
        let settled=false,failed=false,lastTool=0,lastUsage=0,lastProgress=0,bytes=0,diagnostics=0;
        let active=false,usageActive=false,progressActive=false;
        const models=new Map<number,ReturnType<typeof startOperation>>();
        const cleanup=()=>{settled=true;signal.removeEventListener("abort",abort);entry.child.off("message",message);entry.child.off("close",closed);entry.child.off("error",error);for(const model of models.values())model.end(true);models.clear();};
        const fail=(code="EXECUTION_FAILED")=>{
          if(settled || failed)return;failed=true;
          // Do not lend a failed/cancelled process to another run; wait for native writer ownership to end.
          void retire(id,entry).then(()=>{if(!settled){cleanup();reject(new RuntimeError(code));}});
        };
        const abort=()=>fail(),error=()=>fail();
        const closed=()=>{if(!settled && !failed){cleanup();reject(new RuntimeError("EXECUTION_FAILED"));}};
        const send=(payload:object)=>{if(!settled && !failed && entry.child.connected)entry.child.send({requestId,payload},err=>{if(err)fail();});};
        const message=(raw:unknown)=>{
          if(settled || failed)return;
          const envelope=Envelope.safeParse(raw);
          if(!envelope.success){fail();return;}
          if(envelope.data.requestId!==requestId)return; // Never route a late response/ACK into the next run.
          const parsed=ChildMessage.safeParse(envelope.data.payload);if(!parsed.success){fail();return;}
          const value=parsed.data;
          if(value.kind==="diagnostic"){if(++diagnostics>16)fail();else recordDiagnostic("dsh.child",value.detail,{runId:input.runId});return;}
          if(value.kind==="failed"){
            if(value.code==="NATIVE_HISTORY_REQUIRED" && lastTool===0 && lastUsage===0){cleanup();reject(new RuntimeError(value.code));return;}
            fail(value.code);return;
          }
          if(value.kind==="result"){
            if(active || usageActive || progressActive){fail();return;}
            recycle=(value.rssBytes??0)>config.maxRssBytes;
            entry.turns++;entry.engineStarts=value.engineStarts;cleanup();resolve(value.output);return;
          }
          if(active || usageActive || progressActive){fail();return;}
          if(value.kind==="progress"){
            if(value.id!==++lastProgress){fail();return;}
            bytes+=value.report.kind==="text"?Buffer.byteLength(value.report.text):0;
            if(bytes>MODEL_OUTPUT_MAX_CHARS*8){fail();return;}
            if(value.report.kind==="text")models.get(value.report.call)?.firstText();
            progressActive=true;
            void reportProgress(value.report).then(()=>{progressActive=false;send({kind:"progress-ack",id:value.id});},()=>{progressActive=false;fail();});return;
          }
          if(value.kind==="usage"){
            if(value.id!==++lastUsage || lastUsage>input.definition.execution.maxTurns*2){fail();return;}
            if(value.report.phase==="started")models.set(value.report.call,startOperation("model.call",{"run.id":input.runId,"model.call":value.report.call}));
            else {models.get(value.report.call)?.end();models.delete(value.report.call);}
            usageActive=true;
            void reportUsage(value.report).then(()=>{usageActive=false;send({kind:"usage-ack",id:value.id});},()=>{usageActive=false;fail();});return;
          }
          if(value.id!==++lastTool || lastTool>config.maxToolCalls || !allowedTool(input, value.call)){fail();return;}
          active=true;
          void tool(value.call).then(result=>{active=false;send({kind:"tool-result",id:value.id,result});},()=>{active=false;fail();});
        };
        entry.child.on("message",message);entry.child.once("close",closed);entry.child.once("error",error);
        signal.addEventListener("abort",abort,{once:true});
        if(signal.aborted)abort();else{
          const {maxSessions:_max,idleMs:_idle,maxRssBytes:_rss,...start}=config;
          send({kind:"start",keepAlive:true,input,...start});
        }
      });
    }finally{
      if(entries.get(id)===entry){
        entry.busy=false;entry.used=performance.now();
        if(recycle || closing)await retire(id,entry);
        else {entry.timer=setTimeout(()=>{void retire(id,entry);},config.idleMs);entry.timer.unref();}
      }
    }
  };
  return {execute,
    sessionIds:()=>[...entries.keys()],
    stats:()=>[...entries].map(([sessionId,e])=>({sessionId,pid:e.child.pid,busy:e.busy,turns:e.turns,engineStarts:e.engineStarts})),
    async retire(ids:string[]){await Promise.all(ids.map(id=>{const e=entries.get(id);return e?retire(id,e):Promise.resolve();}));},
    async close(){closing=true;await gate;await Promise.all([...entries].map(([id,e])=>retire(id,e)));await Promise.all(retiring.values());},
  };
}
