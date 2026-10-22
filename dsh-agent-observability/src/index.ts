import { createHash, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir, rename, stat, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { context, trace, ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags, type Context, type Span, type Attributes } from "@opentelemetry/api";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { BatchSpanProcessor, type SpanExporter } from "@opentelemetry/sdk-trace-base";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { Registry, Counter, Gauge, Histogram } from "@prometheus-io/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { LogController } from "fastify";
export function requestLogging(){return new LogController({disableRequestLogging:true});}

const buckets=[.001,.0025,.005,.01,.025,.05,.1,.25,.5,1,2.5,5,10,30,60,120,300,600,1800,3600];
const operations=new Registry();
const operationDuration=new Histogram({name:"dsh_operation_duration_seconds",help:"Internal operation duration",labelNames:["service","operation","outcome"],buckets,registers:[operations]});
const firstText=new Histogram({name:"dsh_model_first_text_seconds",help:"Model call start to first visible text (not reasoning)",labelNames:["service"],buckets,registers:[operations]});
const queueWait=new Histogram({name:"dsh_agent_queue_wait_seconds",help:"Run creation to execution start; wall clock estimate",labelNames:["service"],buckets,registers:[operations]});
const serviceName=()=>process.env.OBS_SERVICE_NAME ?? "dsh-agent";
export function observeQueueWait(seconds:number){if(Number.isFinite(seconds))queueWait.observe({service:serviceName()},Math.max(0,seconds));}
export function startOperation(name:string,attributes:Attributes={}) {
  configureTelemetry();const span=trace.getTracer("dsh-agent").startSpan(name,{attributes}),start=performance.now();let ended=false,first=false;
  return {firstText(){if(!first){first=true;firstText.observe({service:serviceName()},(performance.now()-start)/1000);span.addEvent("first.visible.text");}},
    end(failed=false){if(ended)return;ended=true;if(failed)span.setStatus({code:SpanStatusCode.ERROR});span.end();operationDuration.observe({service:serviceName(),operation:name,outcome:failed?"error":"ok"},(performance.now()-start)/1000);},
  };
}
export const traceParentPattern=/^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-0[01]$/;
let provider: NodeTracerProvider | undefined;
const errors=new WeakSet<Span>();
let pendingLogs=0, droppedLogs=0, exporterErrors=0;
let writes=Promise.resolve();
export function configureTelemetry(service=process.env.OBS_SERVICE_NAME ?? "dsh-agent", exporter?: SpanExporter) {
  if(provider) return provider;
  const endpoint=process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  if(endpoint) {
    const url=new URL(endpoint);
    if(!["http:","https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !["localhost","127.0.0.1","[::1]"].includes(url.hostname) && url.protocol!=="https:") throw new Error("Trace endpoint requires loopback HTTP or HTTPS");
  }
  const output=exporter ?? (endpoint ? new OTLPTraceExporter({url:endpoint,timeoutMillis:1500}) : undefined);
  const guarded: SpanExporter | undefined=output && {
    export(spans,done) { try { output.export(spans,result=>{if(result.code!==0) exporterErrors++;done(result);}); } catch { exporterErrors++;done({code:1}); } },
    shutdown:()=>output.shutdown(),
  };
  provider=new NodeTracerProvider({resource:resourceFromAttributes({"service.name":service}),
    spanProcessors:guarded?[new BatchSpanProcessor(guarded,{maxQueueSize:2048,maxExportBatchSize:128,scheduledDelayMillis:1000,exportTimeoutMillis:2000})]:[]});
  provider.register(); return provider;
}
export async function flushTelemetry() { await writes; await provider?.forceFlush().catch(()=>{exporterErrors++;}); }
export async function shutdownTelemetry() { await flushTelemetry(); await provider?.shutdown().catch(()=>{}); }
export function traceparent() {
  const sc=trace.getSpan(context.active())?.spanContext();
  return sc && sc.traceId!=="0".repeat(32) ? `00-${sc.traceId}-${sc.spanId}-${sc.traceFlags & TraceFlags.SAMPLED ? "01":"00"}` : undefined;
}
export function traceId() { return trace.getSpan(context.active())?.spanContext().traceId; }
export function remoteContext(parent: unknown): Context {
  if(typeof parent!=="string" || !traceParentPattern.test(parent)) return ROOT_CONTEXT;
  const [,traceId,spanId]=parent.split("-");
  // Internal telemetry is always recorded; an external sampling flag is not an authorization.
  return trace.setSpanContext(ROOT_CONTEXT,{traceId:traceId!,spanId:spanId!,traceFlags:TraceFlags.SAMPLED,isRemote:true});
}
const allowedCodes=new Set(["ECONNREFUSED","ECONNRESET","ETIMEDOUT","ENOTFOUND","EPIPE","57014","40P01","40001","23505","MODEL_OUTPUT_LIMIT","LEASE_LOST","TOOL_DENIED","DEPENDENCY_UNAVAILABLE","QUOTA_EXCEEDED","EXECUTION_FAILED","TIMEOUT","RATE_LIMIT","SERVER","TRANSPORT","EMPTY_RESPONSE"]);
export function safeError(error: unknown) {
  type ErrorShape={name?:unknown;code?:unknown;stack?:unknown;status?:unknown;statusCode?:unknown;cause?:unknown};
  const e:ErrorShape=error && typeof error==="object" ? error : {};
  const chain=[e];for(let i=0;i<3;i++){const cause=chain.at(-1)?.cause;if(!cause || typeof cause!=="object" || chain.includes(cause))break;chain.push(cause);}
  const type=typeof e.name==="string" && ["Error","TypeError","RangeError","AbortError","TimeoutError","ZodError"].includes(e.name)?e.name:"Error";
  const code=chain.map(item=>item.code).find(value=>typeof value==="string" && allowedCodes.has(value)) as string ?? "UNCLASSIFIED";
  const stack=typeof e.stack==="string"?e.stack.slice(0,65536).split("\n").slice(1).filter(line=>/^\s+at /.test(line)).join("\n"):"";
  // Only repository frame locations, never exception messages, SQL, provider bodies or absolute paths.
  const locations=[...stack.matchAll(/dsh-agent-[a-z-]+[\\/](?:src|dist)[\\/][a-zA-Z0-9_.-]+:\d+:\d+/g)].slice(0,6).map(m=>m[0].replaceAll("\\","/"));
  const status=chain.flatMap(item=>[item.status,item.statusCode]).find(value=>typeof value==="number" && Number.isInteger(value) && value>=100 && value<=599) as number | undefined;
  return {type,code, fingerprint:createHash("sha256").update(JSON.stringify([type,code,locations])).digest("hex").slice(0,16),locations,...(status?{status}:{})};
}
function log(record: Record<string,unknown>) {
  const directory=process.env.OBS_LOG_DIR;
  if(process.env.OBS_ENABLED==="false") return;
  if(!directory){if(process.env.OBS_ENABLED==="true"){if(process.stdout.writableLength>8*1024*1024)droppedLogs++;else process.stdout.write(JSON.stringify({time:new Date().toISOString(),...record})+"\n");}return;}
  if(pendingLogs>=4096) {droppedLogs++;return;}
  const service=(process.env.OBS_SERVICE_NAME ?? "dsh-agent").replace(/[^a-zA-Z0-9_-]/g,"_").slice(0,64);
  const path=resolve(directory,service+".jsonl"), line=JSON.stringify({time:new Date().toISOString(),...record})+"\n";
  if(Buffer.byteLength(line)>8192) {droppedLogs++;return;}
  pendingLogs++;
  writes=writes.then(async()=>{
    await mkdir(directory,{recursive:true,mode:0o700});
    if((await stat(path).catch(()=>null))?.size! >= 10*1024*1024) {
      await unlink(path+".5").catch(()=>{});
      for(let i=4;i>=1;i--) await rename(path+"."+i,path+"."+(i+1)).catch(()=>{});
      await rename(path,path+".1");
    }
    await appendFile(path,line,{mode:0o600});
  }).catch(()=>{droppedLogs++;}).finally(()=>{pendingLogs--;});
}
type Diagnostic=ReturnType<typeof safeError>;
let diagnosticReporter:((stage:string,detail:Diagnostic)=>void)|undefined;
export function setDiagnosticReporter(reporter:(stage:string,detail:Diagnostic)=>void){diagnosticReporter=reporter;}
export function recordDiagnostic(stage:string,detail:Diagnostic,attributes:Record<string,string|number>={}) {
  const current=trace.getSpan(context.active());if(current)errors.add(current);
  trace.getSpan(context.active())?.setStatus({code:SpanStatusCode.ERROR});
  trace.getSpan(context.active())?.addEvent("diagnostic",{"error.type":detail.type,"error.code":detail.code,"error.fingerprint":detail.fingerprint,"error.locations":detail.locations});
  log({event:"diagnostic",stage,traceId:traceId(),spanId:trace.getSpan(context.active())?.spanContext().spanId,...detail,...attributes});
}
export function diagnostic(stage: string, error: unknown, attributes: Record<string,string|number> = {}) {
  const detail=safeError(error);recordDiagnostic(stage,detail,attributes);try{diagnosticReporter?.(stage,detail);}catch{droppedLogs++;}
}
export async function observed<T>(name: string, work:()=>Promise<T>, attributes: Attributes = {}, parent?: string):Promise<T> {
  configureTelemetry();
  return trace.getTracer("dsh-agent").startActiveSpan(name,{attributes},parent?remoteContext(parent):context.active(),async span=>{
    const start=performance.now();let failed=false;
    try {return await work();}
    catch(error) {failed=true;span.setStatus({code:SpanStatusCode.ERROR});diagnostic(name,error);throw error;}
    finally {failed ||= errors.has(span);span.end();operationDuration.observe({service:serviceName(),operation:name,outcome:failed?"error":"ok"},(performance.now()-start)/1000);log({event:"operation",operation:name,traceId:span.spanContext().traceId,spanId:span.spanContext().spanId,durationMs:performance.now()-start,outcome:failed?"error":"ok"});}
  });
}
export function observeDatabase<T extends {query: Function; transaction: Function}>(db:T,schema:string):T {
  const wrap=(client:{query:Function})=>({query:(sql:string,values?:unknown[])=>observed("db.query",()=>client.query(sql,values),{"db.system.name":"postgresql","db.namespace":schema,"db.operation.name":/^\s*(?:\/\*.*?\*\/\s*)?([A-Za-z]+)/.exec(sql)?.[1]?.toUpperCase() ?? "OTHER"})});
  return {...db,...wrap(db),transaction:(work:(tx:unknown)=>Promise<unknown>)=>observed("db.transaction",()=>db.transaction((tx:{query:Function})=>work(wrap(tx))),{"db.system.name":"postgresql","db.namespace":schema})} as T;
}

// Client span covers body consumption/cancellation, not just response headers. Never record
// URLs, query strings, credentials or payloads. Only the remote host and HTTP method.
export async function observedFetch(input: string | URL | Request, init?: RequestInit):Promise<Response> {
  configureTelemetry();
  const url=new URL(input instanceof Request?input.url:String(input));
  const method=(init?.method ?? (input instanceof Request?input.method:"GET")).toUpperCase();
  const span=trace.getTracer("dsh-agent").startSpan("HTTP client",{kind:SpanKind.CLIENT,attributes:{"http.request.method":method,"server.address":url.hostname}});
  const ctx=trace.setSpan(context.active(),span), headers=new Headers(init?.headers ?? (input instanceof Request?input.headers:undefined));
  const sc=span.spanContext();headers.set("traceparent",`00-${sc.traceId}-${sc.spanId}-01`);
  let ended=false; const end=(error?:unknown)=>{if(ended)return;ended=true;if(error){span.setStatus({code:SpanStatusCode.ERROR});context.with(ctx,()=>diagnostic("http.client",error));}span.end();};
  try {
    const response=await context.with(ctx,()=>globalThis.fetch(input,{...init,headers}));
    span.setAttribute("http.response.status_code",response.status);if(response.status>=500)span.setStatus({code:SpanStatusCode.ERROR});
    if(!response.body){end();return response;}
    const reader=response.body.getReader();
    const body=new ReadableStream<Uint8Array>({async pull(controller){try{const item=await reader.read();if(item.done){end();controller.close();}else controller.enqueue(item.value);}catch(error){end(error);controller.error(error);}},
      async cancel(reason){try{await reader.cancel(reason);}finally{end();}}});
    return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
  }catch(error){end(error);throw error;}
}

export function instrumentHttp(app:FastifyInstance,service:string,options:{secret?:string;trustParent?:boolean;onRecord?:(record:Record<string,unknown>)=>void}={}) {
  configureTelemetry();
  const registry=new Registry();registry.setDefaultLabels({service});
  const labels=["method","route","status","outcome"] as const;
  const completed=new Counter({name:"dsh_http_requests_total",help:"Completed HTTP requests (excluding health/metrics/SSE)",labelNames:labels,registers:[registry]});
  const arrived=new Counter({name:"dsh_http_arrivals_total",help:"Arrivals including requests still in flight",labelNames:["method","route"],registers:[registry]});
  const duration=new Histogram({name:"dsh_http_request_duration_seconds",help:"HTTP completion latency, not SSE connection lifetime",labelNames:labels,buckets,registers:[registry]});
  const inflight=new Gauge({name:"dsh_http_in_flight",help:"Current HTTP requests including SSE",registers:[registry]});
  const streams=new Histogram({name:"dsh_http_stream_duration_seconds",help:"SSE lifetime until disconnect",labelNames:labels,buckets,registers:[registry]});
  const headersTime=new Histogram({name:"dsh_http_response_headers_seconds",help:"Time until response headers",labelNames:["method","route"],buckets,registers:[registry]});
  new Gauge({name:"dsh_observability_log_dropped",help:"Log records lost due to IO or capacity",registers:[registry],collect(){this.set(droppedLogs);}});
  new Gauge({name:"dsh_observability_export_errors",help:"Trace export failures",registers:[registry],collect(){this.set(exporterErrors);}});
  const states=new WeakMap<FastifyRequest,{span:Span;start:number;done:boolean;method:string;route:string;skip:boolean}>();
  app.addHook("onRequest",(req,reply,done)=>{
    const route=req.routeOptions.url ?? "unmatched", method=["GET","POST","PUT","PATCH","DELETE","HEAD","OPTIONS"].includes(req.method)?req.method:"OTHER";
    const skip=route.startsWith("/health/") || route==="/metrics" || route==="/observability/metrics";
    if(skip){done();return;}
    const parent=options.trustParent!==false?remoteContext(req.headers.traceparent):ROOT_CONTEXT;
    const span=trace.getTracer(service).startSpan(`${method} ${route}`,{kind:SpanKind.SERVER,attributes:{"http.request.method":method,"http.route":route,"service.name":service}},parent);
    const state={span,start:performance.now(),done:false,method,route,skip};states.set(req,state);
    let streamResponse=false,headersRecorded=false;
    if(!skip){inflight.inc();arrived.inc({method,route});}
    reply.header("x-trace-id",span.spanContext().traceId).header("x-request-id",req.id);
    const finish=(normal:boolean)=>{
      if(state.done)return;state.done=true;
      const seconds=(performance.now()-state.start)/1000, outcome=normal?"completed":"aborted";
      const status=outcome==="aborted"?"499":String(reply.statusCode);
      const streaming=streamResponse || String(reply.raw.getHeader("content-type") ?? reply.getHeader("content-type") ?? "").includes("text/event-stream");
      if(!skip){inflight.dec();const tags={method,route,status,outcome};if(streaming)streams.observe(tags,seconds);else{completed.inc(tags);duration.observe(tags,seconds);}}
      span.setAttribute("http.response.status_code",Number(status));span.setAttribute("request.outcome",outcome);
      if(Number(status)>=500 || outcome==="aborted")span.setStatus({code:SpanStatusCode.ERROR});span.end();
      if(!skip){const record={event:"http.request",service,requestId:req.id,traceId:span.spanContext().traceId,spanId:span.spanContext().spanId,method,route,status:Number(status),outcome,streaming,durationMs:seconds*1000};log(record);if(!process.env.OBS_LOG_DIR && process.env.OBS_ENABLED!=="true")req.log.info(record);options.onRecord?.(record);}
    };
    reply.raw.once("finish",()=>finish(true));reply.raw.once("close",()=>finish(reply.raw.writableFinished));
    const writeHead=reply.raw.writeHead;
    reply.raw.writeHead=function(this:typeof reply.raw,...args:Parameters<typeof writeHead>){
      const values=(args as unknown[])[typeof args[1]==="string"?2:1];
      if(Array.isArray(values)){for(let i=0;i<values.length;i+=2)if(String(values[i]).toLowerCase()==="content-type")streamResponse=String(values[i+1]).includes("text/event-stream");}
      else if(values && typeof values==="object")streamResponse=Object.entries(values).some(([k,v])=>k.toLowerCase()==="content-type" && String(v).includes("text/event-stream"));
      if(!skip && !headersRecorded){headersRecorded=true;headersTime.observe({method,route},(performance.now()-state.start)/1000);}
      return writeHead.apply(this,args);
    } as typeof writeHead;
    context.with(trace.setSpan(parent,span),done);
  });
  app.addHook("onError",(req,_reply,error,done)=>{const state=states.get(req);if(state){state.span.setStatus({code:SpanStatusCode.ERROR});context.with(trace.setSpan(ROOT_CONTEXT,state.span),()=>diagnostic("http.handler",error));}done();});
  const secret=options.secret ?? process.env.OBS_METRICS_SECRET;
  if(secret){if(Buffer.byteLength(secret)<32)throw new Error("Strong observability credential required");
    const expected=createHash("sha256").update("Bearer "+secret).digest();
    app.get("/observability/metrics",async(req,reply)=>{
      reply.header("cache-control","no-store");
      if(!timingSafeEqual(expected,createHash("sha256").update(req.headers.authorization ?? "").digest()))return reply.code(401).send({error:"UNAUTHENTICATED"});
      return reply.type(registry.contentType).send(await registry.metrics()+"\n"+await operations.metrics());
    });
  }
  app.addHook("onClose",async()=>{await flushTelemetry();});
  return registry;
}
