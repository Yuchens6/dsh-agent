import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { cp, mkdir, readFile, writeFile, readdir, lstat, realpath } from "node:fs/promises";
import { resolve, relative, isAbsolute, extname, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import LocalAttachmentStore from "@deepseek-ai/dsh-attachment-local";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import { v5 } from "uuid";
import { PptWorkflowExchange, PptWorkflowResult, type PptWorkflow, type WorkspaceAuthorization } from "@dsh-agent/contracts";
import type { WorkspaceRepository } from "./repository.js";
import { WorkspaceError } from "./errors.js";

type Config={source:string;root:string;python:string;nodeModules?:string;attachmentRoot?:string};
type Result=ReturnType<typeof PptWorkflowResult.parse>;
type Job={scope:string;session:string;until:number;stop:AbortController;result?:Result};
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
export async function safeWorkflowPath(root:string,name:string){
  const target=resolve(root,name),rel=relative(root,target);
  if(!rel || rel.startsWith("..") || isAbsolute(rel) || name.includes("\0"))throw new Error("Path outside project");
  let parent=target;
  while(parent!==root){
    const info=await lstat(parent).catch((e:NodeJS.ErrnoException)=>{if(e.code==="ENOENT")return;throw e;});
    if(info?.isSymbolicLink())throw new Error("Links are not allowed");
    parent=dirname(parent);
  }
  return target;
}

export function pptWorkflowService(config:Config,repository:WorkspaceRepository){
  if(!isAbsolute(config.source)||!isAbsolute(config.root)||!isAbsolute(config.python))throw new Error("Absolute workflow deployment paths required");
  const jobs=new Map<string,Job>(),busy=new Set<string>(),initializing=new Map<string,Promise<string>>();
  const scopeKey=(s:WorkspaceAuthorization)=>JSON.stringify([s.actor.tenantId,s.actor.uid,s.workspaceId,s.sessionId]);
  const runKey=(s:WorkspaceAuthorization)=>JSON.stringify([scopeKey(s),s.workerId,s.runId,s.attempt,s.leaseId]);
  const timer=setInterval(()=>{for(const [id,job] of jobs)if(Date.now()>job.until){job.stop.abort();if(job.result)jobs.delete(id);}},1000);timer.unref();
  async function initialize(scope:WorkspaceAuthorization){
    const key=hash(scopeKey(scope));
    let pending=initializing.get(key);
    if(!pending){pending=(async()=>{
      const root=resolve(config.root,key);
      await mkdir(root,{recursive:true});
      const marker=resolve(root,".installed");
      if(await readFile(marker,"utf8").catch(()=>"")!=="1"){
        for(const name of ["README.md","AGENTS.md","skills","PPT模板规划","PPT版式知识库","ppt-rebuilder-king-test"]){
          await cp(resolve(config.source,name),resolve(root,name),{recursive:true,force:true,filter:async path=>{
            const parts=relative(config.source,path).split(/[\\/]/);
            if(parts.some(p=>["runs","__pycache__",".git","05_处理记录","00_待处理PPT"].includes(p)))return false;
            if(parts.includes("node_modules") && !parts.slice(0,4).join("/").startsWith("ppt-rebuilder-king-test/work/compat-runtime/node_modules"))return false;
            if((await lstat(path)).isSymbolicLink())throw new Error("Workflow package contains a link");return true;
          }});
        }
        await writeFile(marker,"1");
      }
      // Deployment-owned conversion fix; never touches project state or R28's
      // signed runtime manifest. Applied once when this service opens the scope.
      for(const name of ["workflow.py","content_stage.py","content_r28.py","text_repair.py","design_pipeline.py","DESIGN.md"])
        await cp(resolve(config.source,"PPT模板规划",name),resolve(root,"PPT模板规划",name),{force:true});
      return root;
    })();initializing.set(key,pending);pending.catch(()=>initializing.delete(key));}
    return pending;
  }
  async function invoke(input:PptWorkflow,scope:WorkspaceAuthorization,signal:AbortSignal,guard:()=>Promise<void>):Promise<Result>{
    const root=await initialize(scope),project=resolve(root,"PPT模板规划/runs",input.project);
    await mkdir(project,{recursive:true});signal.throwIfAborted();
    const path=input.path?await safeWorkflowPath(input.operation==="export-resource"?root:project,input.path):undefined;
    const required=()=>{if(!path)throw new Error("path required");return path;};
    if(input.operation==="resource"){
      if(!input.path || input.path.startsWith("PPT模板规划/runs/"))throw new Error("Use read for project files");
      const resource=await safeWorkflowPath(root,input.path);
      if(![".md",".json",".txt",".py"].includes(extname(resource)))throw new Error("Text resource required");
      const data=await readFile(resource,"utf8");if(data.length>500000)throw new Error("Read a smaller resource");return {ok:true,data};
    }
    if(input.operation==="list"){
      const directory=path??project;
      return {ok:true,data:(await readdir(directory,{withFileTypes:true})).map(e=>({name:e.name,directory:e.isDirectory()}))};
    }
    if(input.operation==="read"){
      if(![".json",".md",".txt",".jsonl"].includes(extname(required())))throw new Error("Text file required; export images to inspect them");
      const data=await readFile(required(),"utf8");if(data.length>500000)throw new Error("Read a smaller project file");return {ok:true,data};
    }
    if(input.operation==="write" || input.operation==="import"){
      if(!input.path?.startsWith("inbox/"))throw new Error("Inputs must be written beneath inbox/");
      let bytes:Buffer;
      if(input.operation==="write"){
        if(input.content===undefined || ![".json",".md",".txt"].includes(extname(required())))throw new Error("JSON or text input required");
        if(extname(required())===".json"){
          const check=(v:unknown):void=>{if(typeof v==="string" && (isAbsolute(v)||/^(?:[a-z]:|\\\\|file:)/i.test(v)||/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(v)))throw new Error("Use project-relative paths in JSON");if(Array.isArray(v))v.forEach(check);else if(v&&typeof v==="object")Object.values(v).forEach(check);};
          check(JSON.parse(input.content));
        }
        bytes=Buffer.from(input.content);
      }else{
        if(input.attachmentId){
          if(input.source)throw new Error("Select one input source");
          const attachment=scope.workflowAttachments?.find(a=>a.id===input.attachmentId);
          if(!attachment || !config.attachmentRoot || attachment.expiresAt&&Date.parse(attachment.expiresAt)<=Date.now())throw new Error("Attachment not authorized or expired");
          if(![".png",".jpg",".jpeg",".webp",".gif",".pdf",".docx",".xlsx",".pptx",".json",".txt",".md",".csv"].includes(extname(required())))throw new Error("Unsupported attachment extension");
          const ctx=new Context();
          try{
            await ctx.plugin(LocalAttachmentStore,{dshHome:resolve(config.attachmentRoot,hash(JSON.stringify([scope.actor.tenantId,scope.actor.uid])))});
            const store=ctx.attachments as LocalAttachmentStore;
            if(attachment.file){const chunks:Uint8Array[]=[];for await(const chunk of store.readFileStream({...attachment.file,attachmentId:AttachmentId(attachment.file.attachmentId)},signal))chunks.push(chunk);bytes=Buffer.concat(chunks);}
            else if(attachment.image)bytes=Buffer.from((await store.readImage({...attachment.image,attachmentId:AttachmentId(attachment.image.attachmentId)},signal)).data);
            else throw new Error("Invalid attachment");
          }finally{await ctx.fiber.dispose();}
        }else{
          if(!input.source)throw new Error("Exact workspace source version or attachmentId required");
          const source=await repository.download(scope.actor,scope.workspaceId,input.source.path,input.source.version);
          if(![".png",".pptx",".json",".txt",".md"].includes(extname(required())))throw new Error("Unsupported input extension");
          bytes=Buffer.from(source.dataBase64,"base64");
        }
      }
      await guard();signal.throwIfAborted();await mkdir(dirname(required()),{recursive:true});await writeFile(required(),bytes);
      return {ok:true,data:{path:input.path,sha256:hash(bytes.toString("base64"))}};
    }
    if(input.operation==="export" || input.operation==="export-resource"){
      if(input.operation==="export-resource" && (!input.path?.startsWith("PPT版式知识库/") || extname(required())!==".png"))throw new Error("Only library reference PNGs can be exported as resources");
      if(!input.outputPath || input.expectedVersion===undefined)throw new Error("outputPath and expectedVersion required");
      const bytes=await readFile(required());await guard();signal.throwIfAborted();
      const runScope=JSON.stringify(["ppt.workflow",scope.sessionId,input.project,input.path,hash(bytes.toString("base64")),input.outputPath,input.expectedVersion]);
      const jobId=v5(runScope,scope.workspaceId);
      const old=await repository.exportReceipt(scope.actor,scope.workspaceId,jobId,runScope);if(old)return {ok:true,data:old};
      let file;
      if(extname(required())===".pptx")file=await repository.writePresentation(scope.actor,scope.workspaceId,input.outputPath,input.expectedVersion,bytes,jobId,runScope,guard,scope);
      else if(extname(required())===".png")file=await repository.writeImage(scope,input.outputPath,input.expectedVersion,bytes,jobId,runScope,guard);
      else if([".md",".txt",".json"].includes(extname(required())))file=await repository.write(scope.actor,scope.workspaceId,{path:input.outputPath,expectedVersion:input.expectedVersion,content:bytes.toString("utf8")},guard,scope);
      else throw new Error("Export supports PNG, PPTX, JSON and text");
      return {ok:true,data:file};
    }
    if(!input.command)throw new Error("command required");
    const args=input.args??[];
    if(input.command==="images" && args[0]==="confirm")throw new Error("Use workflow approve-pages with user confirmation");
    if(args.includes("--user-confirmed") || args[0]?.startsWith("approve-")){
      const index=args.findIndex(a=>a==="--fingerprint"||a==="--outline-fingerprint");
      if(index<0 || !scope.confirmedFingerprints?.includes(args[index+1]!))throw new Error("Show the current artifact and ask the user to send: 确认 <current 64-character fingerprint>");
    }
    const bridge=fileURLToPath(new URL("../scripts/ppt_workflow_bridge.py",import.meta.url));
    return new Promise<Result>((done,reject)=>{
      // Only infrastructure paths are inherited. Provider and database secrets stay in the parent.
      const env:NodeJS.ProcessEnv={PYTHONUTF8:"1",PYTHONDONTWRITEBYTECODE:"1",PYTHONNOUSERSITE:"1",PPT_R28_NODE_MODULES:config.nodeModules??resolve(config.source,"dependencies/r28/node_modules")};
      for(const key of ["PATH","SystemRoot","WINDIR","TEMP","TMP","ProgramFiles","ProgramFiles(x86)"])if(process.env[key])env[key]=process.env[key];
      env.NODE_PATH=[env.PPT_R28_NODE_MODULES].join(delimiter);
      const child=spawn(config.python,["-B",bridge,root],{detached:process.platform!=="win32",windowsHide:true,stdio:["pipe","pipe","pipe"],env});
      let output="",errors="",size=0;
      const kill=()=>{if(process.platform==="win32"&&child.pid)spawn("taskkill",["/PID",String(child.pid),"/T","/F"],{windowsHide:true,stdio:"ignore"}).on("error",()=>child.kill());else if(child.pid)try{process.kill(-child.pid,"SIGKILL");}catch{/* already exited */}};
      signal.addEventListener("abort",kill,{once:true});if(signal.aborted)kill();
      child.stdout.on("data",b=>{size+=b.length;if(size>2*1024*1024)kill();else output+=b.toString();});
      child.stderr.on("data",b=>{errors=(errors+b.toString()).slice(-8000);});
      child.stdin.on("error",()=>{});child.stdin.end(JSON.stringify(input));
      child.once("error",reject);
      child.once("close",code=>{signal.removeEventListener("abort",kill);if(signal.aborted)return reject(new Error("Workflow interrupted; resume its checkpoint"));
        if(code!==0)return reject(new Error(errors||"Workflow process failed"));
        try{const result=PptWorkflowResult.parse(JSON.parse(output));
          // Return portable paths; the model never needs the host scope directory.
          const portable=(v:unknown):unknown=>{
            if(typeof v==="string")return v.split(project.replaceAll("\\","/")+"/").join("").split(project+"\\").join("").split(root.replaceAll("\\","/")+"/").join("").split(root+"\\").join("");
            if(Array.isArray(v))return v.map(portable);
            if(v&&typeof v==="object")return Object.fromEntries(Object.entries(v).map(([k,item])=>[k,portable(item)]));return v;
          };
          done(PptWorkflowResult.parse(portable(result)));
        }catch(error){reject(error);}});
    });
  }
  return {
    async exchange(raw:unknown,scope:WorkspaceAuthorization,guard:()=>Promise<void>){
      const request=PptWorkflowExchange.parse(raw),identity=runKey(scope);
      let id=request.jobId,job=id?jobs.get(id):undefined;
      if(id){if(!job||job.scope!==identity)throw new WorkspaceError(404,"NOT_FOUND");}
      else{
        const session=scopeKey(scope);if(busy.has(session))throw new WorkspaceError(409,"INVALID_STATE");
        if([...jobs.values()].filter(j=>!j.result).length>=2)throw new WorkspaceError(429,"QUOTA_EXCEEDED");
        id=randomUUID();job={scope:identity,session,until:Date.now()+15000,stop:new AbortController()};jobs.set(id,job);busy.add(session);
        const current=job;
        void invoke(request.input!,scope,AbortSignal.any([current.stop.signal,AbortSignal.timeout(600000)]),guard)
          .then(result=>{current.result=result;},error=>{current.result={ok:false,error:String(error instanceof Error?error.message:error)};})
          .finally(()=>{busy.delete(session);current.until=Date.now()+60000;});
      }
      job!.until=Math.min(Date.now()+15000,Date.parse(scope.leaseExpiresAt));
      return {jobId:id!,state:job!.result?"done" as const:"running" as const,...(job!.result?{result:job!.result}:{})};
    },
    close(){clearInterval(timer);for(const job of jobs.values())job.stop.abort();},
  };
}
