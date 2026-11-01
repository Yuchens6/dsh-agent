import { randomUUID } from "node:crypto";
import { ARTIFACT_MAX_BYTES, PresentationJobInput, PresentationJobPoll, PresentationJobStatus } from "@dsh-agent/contracts";
import type { z } from "zod";
import { observed, diagnostic } from "@dsh-agent/observability";

export class PresentationError extends Error {
  constructor(public statusCode:number, public code:string) { super(code); }
}
export type Renderer = (input: PresentationJobInput, signal:AbortSignal) => Promise<Buffer>;
type Job = { id:string; input:PresentationJobInput; controller:AbortController; state:"queued"|"running"|"ready"|"failed";
  created:number; touched:number; finished?:number; bytes?:Buffer };

// Bounded, transient render jobs. Durable publication is exclusively owned by workspace.
export class PresentationJobs {
  private jobs = new Map<string,Job>();
  private running = 0;
  private closed = false;
  constructor(private render:Renderer, private limits={concurrency:1,capacity:8,deadlineMs:180_000,leaseMs:30_000,retentionMs:300_000}, private now=Date.now) {}
  start(raw:PresentationJobInput) {
    this.sweep();
    const input=PresentationJobInput.parse(raw);
    if(this.closed || this.jobs.size>=this.limits.capacity) throw new PresentationError(429,"PRESENTATION_BUSY");
    // One active job per run/lease; a lost start response must not amplify rendering.
    if([...this.jobs.values()].some(job=>JSON.stringify(job.input.scope)===JSON.stringify(input.scope) && ["queued","running"].includes(job.state))) throw new PresentationError(429,"PRESENTATION_BUSY");
    const job:Job={id:randomUUID(),input,controller:new AbortController(),state:"queued",created:this.now(),touched:this.now()};
    this.jobs.set(job.id,job); this.pump(); return this.view(job);
  }
  poll(raw:z.infer<typeof PresentationJobPoll>) {
    this.sweep(); const data=PresentationJobPoll.parse(raw), job=this.jobs.get(data.jobId);
    if(!job || JSON.stringify(job.input.scope)!==JSON.stringify(data.scope)) throw new PresentationError(404,"NOT_FOUND");
    job.touched=this.now(); return this.view(job);
  }
  private view(job:Job):z.infer<typeof PresentationJobStatus> {
    if(job.state==="ready") return {state:"ready",jobId:job.id,input:job.input.input,dataBase64:job.bytes!.toString("base64")};
    if(job.state==="failed") return {state:"failed",jobId:job.id,code:"PRESENTATION_FAILED"};
    return {state:job.state,jobId:job.id};
  }
  sweep() {
    const now=this.now();
    for(const [id,job] of this.jobs) {
      if(job.finished!==undefined) {if(now-job.finished>this.limits.retentionMs)this.jobs.delete(id);continue;}
      if(now-job.created>this.limits.deadlineMs || now-job.touched>this.limits.leaseMs) {
        job.state="failed";job.finished=now;job.controller.abort();
      }
    }
    this.pump();
  }
  private pump() {
    if(this.closed)return;
    for(const job of this.jobs.values()) {
      if(this.running>=this.limits.concurrency)break;
      if(job.state!=="queued")continue;
      job.state="running";this.running++;
      void Promise.resolve().then(()=>observed("presentation.render",()=>this.render(job.input,job.controller.signal),
        {"run.id":job.input.scope.runId,"presentation.job.id":job.id})).then(bytes=>{
        job.controller.signal.throwIfAborted();
        if(bytes.length<4 || bytes.length>ARTIFACT_MAX_BYTES || bytes.readUInt32LE(0)!==0x04034b50)throw new Error("Invalid artifact");
        job.bytes=bytes;job.state="ready";
      }).catch(error=>{job.state="failed";diagnostic("presentation.job",error,{runId:job.input.scope.runId,jobId:job.id});}).finally(()=>{job.finished=this.now();this.running--;this.pump();});
    }
  }
  metrics() {return {active:this.running,retained:this.jobs.size,queued:[...this.jobs.values()].filter(j=>j.state==="queued").length};}
  close() {this.closed=true;for(const job of this.jobs.values())job.controller.abort();}
}
