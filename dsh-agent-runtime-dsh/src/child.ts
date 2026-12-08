import { Start, ToolReply, UsageReply, ProgressReply, Envelope } from "./protocol.js";
import { setDiagnosticReporter, diagnostic } from "@dsh-agent/observability";
import type { ProgressReporter } from "./progress.js";
import type { UsageReporter } from "./usage.js";
import { NativeEngineHost } from "./engine.js";
import { runNativeWorkflow } from "./workflow.js";
import { deepseekProvider } from "./provider.js";
import { openNativeAttachments } from "./attachments.js";
import { attachmentMessages } from "./context.js";
import type { AgentToolCall, AgentToolResult } from "@dsh-agent/contracts";
import { RuntimeError } from "./client.js";
let stop = new AbortController();
let requestId:string|undefined,closing=false;
const engines=new NativeEngineHost();
let attachmentServices:Awaited<ReturnType<typeof openNativeAttachments>>|undefined,attachmentKey:string|undefined;
function send(payload:object,callback:(error:Error|null)=>void=()=>{}){
  process.send?.(requestId?{requestId,payload}:payload,callback);
}
let diagnostics=0;
setDiagnosticReporter((_stage,detail)=>{if(diagnostics++<16 && process.connected)send({kind:"diagnostic",detail});});
let started = false, id = 0;
let pending: { id: number; resolve: (result: AgentToolResult) => void; reject: () => void } | undefined;
let usageId = 0, usagePending: { id: number; resolve: () => void; reject: () => void } | undefined;
const reportUsage: UsageReporter = report => new Promise((resolve, reject) => {
  if (usagePending || !process.connected) { reject(new Error("Usage channel unavailable")); return; }
  usagePending = { id: ++usageId, resolve, reject: () => reject(new Error("Usage unconfirmed")) };
  send({ kind: "usage", id: usageId, report }, error => { if (error) { usagePending?.reject(); usagePending = undefined; } });
});
let progressId = 0, progressPending: { id: number; resolve: () => void; reject: () => void } | undefined;
const reportProgress: ProgressReporter = report => new Promise((resolve, reject) => {
  if (stop.signal.aborted || progressPending || !process.connected) { reject(new Error("Progress channel unavailable")); return; }
  progressPending = { id: ++progressId, resolve, reject: () => reject(new Error("Progress unconfirmed")) };
  send({ kind: "progress", id: progressId, report }, error => { if (error) { progressPending?.reject(); progressPending = undefined; } });
});
const dispose=async()=>{await engines.dispose();await attachmentServices?.dispose();};
const shutdown = () => { closing=true;stop.abort(); pending?.reject(); usagePending?.reject(); usagePending = undefined; progressPending?.reject(); progressPending = undefined;
  if(!started)void dispose().finally(()=>process.exit(0)); };
process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown); process.on("disconnect", shutdown);
async function tool(call: AgentToolCall): Promise<AgentToolResult> {
  stop.signal.throwIfAborted();
  if (pending || !process.send) throw new Error("IPC unavailable");
  return new Promise((resolve, reject) => {
    const current = ++id;
    pending = { id: current, resolve, reject: () => reject(new Error("Stopped")) };
    send({ kind: "tool", id: current, call }, error => { if (error) { pending?.reject(); pending = undefined; } });
  });
}
process.on("message", raw => {
  if(raw && typeof raw==="object" && "kind" in raw && raw.kind==="dispose"){shutdown();return;}
  const envelope=Envelope.safeParse(raw);
  if(started && requestId && (!envelope.success || envelope.data.requestId!==requestId))return;
  if(envelope.success){if(!started)requestId=envelope.data.requestId;raw=envelope.data.payload;}
  if(closing)return;
  if (!started) {
    const parsed = Start.safeParse(raw);
    if (!parsed.success) { process.exitCode = 1; process.disconnect(); return; }
    started = true;
    stop=new AbortController();id=usageId=progressId=diagnostics=0;
    const { input, apiKey, baseUrl, maxToolCalls, modelRetry, modelCatalog,attachmentRoot,sessionRoot,keepAlive } = parsed.data;
    const execute=async(attachments?:Parameters<typeof deepseekProvider>[4])=>{
      await engines.retain(input.definition.workflow?input.definition.workflow.steps.map(step=>"workflow-"+step.id):["conversation"]);
      const args:Parameters<typeof engines.run>=[input,deepseekProvider(apiKey,baseUrl,modelRetry,modelCatalog,attachments),tool,stop.signal,maxToolCalls,reportUsage,reportProgress,undefined,attachments,sessionRoot?{root:sessionRoot}:undefined,undefined];
      return input.definition.workflow?runNativeWorkflow(...args,engines):engines.run(...args);
    };
    const run=async()=>{
      if(!attachmentMessages(input).some(m=>m.attachments?.length))return execute();
      if(!attachmentRoot || !input.context.attachmentScope)throw new Error("Native attachments not configured");
      const key=JSON.stringify([attachmentRoot,input.context.attachmentScope]);
      if(attachmentKey!==key){await engines.dispose();await attachmentServices?.dispose();attachmentServices=await openNativeAttachments(attachmentRoot,input.context.attachmentScope);attachmentKey=key;}
      return execute(attachmentServices);
    };
    void run().then(
      async output => {if(!keepAlive || closing)await dispose();started=false;send({kind:"result",output,rssBytes:process.memoryUsage().rss,engineStarts:engines.starts},()=>{if(!keepAlive || closing)process.exit(0);});},
      async error => {
        if(keepAlive && !closing && error instanceof RuntimeError && error.code==="NATIVE_HISTORY_REQUIRED"){
          started=false;send({kind:"failed",code:error.code});return;
        }
        diagnostic("dsh.child",error);await dispose().catch(()=>{});send({ kind: "failed", code: error instanceof RuntimeError && ["MODEL_OUTPUT_LIMIT","NATIVE_HISTORY_REQUIRED"].includes(error.code) ? error.code : "EXECUTION_FAILED" }, () => process.exit(1));
      },
    );
    return;
  }
  const progress = ProgressReply.safeParse(raw);
  if (progress.success) {
    if (!progressPending || progress.data.id !== progressPending.id) { shutdown(); return; }
    const current = progressPending; progressPending = undefined; current.resolve(); return;
  }
  const usage = UsageReply.safeParse(raw);
  if (usage.success) {
    if (!usagePending || usage.data.id !== usagePending.id) { shutdown(); return; }
    const current = usagePending; usagePending = undefined; current.resolve(); return;
  }
  const reply = ToolReply.safeParse(raw);
  if (!reply.success || !pending || reply.data.id !== pending.id) { shutdown(); return; }
  const current = pending; pending = undefined; current.resolve(reply.data.result);
});
