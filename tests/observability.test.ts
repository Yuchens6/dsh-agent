import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { instrumentHttp, configureTelemetry, flushTelemetry, observed, observedFetch, traceparent, safeError } from "../dsh-agent-observability/src/index.js";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { serviceDatabase } from "./workspace-catalog-helpers.js";
import { alice } from "./helpers.js";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { processRequest, requestSubject } from "../dsh-agent-run-control/src/consumer.js";
import { createKnowledgeApp } from "../dsh-agent-knowledge/src/app.js";
import { sourceRegistry } from "../dsh-agent-knowledge/src/sources.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exporter=new InMemorySpanExporter();configureTelemetry("observability-test",exporter);
const secret="metrics-"+"s".repeat(40);

test("可观测性：调用链收集器不可达不改变业务响应且暴露导出失败",async()=>{
  const code=`
    import assert from "node:assert/strict";
    import Fastify from "fastify";
    import {instrumentHttp,flushTelemetry,shutdownTelemetry} from "./dsh-agent-observability/dist/index.js";
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://127.0.0.1:1/v1/traces";
    process.env.OBS_ENABLED="false";
    const app=Fastify(), secret="x".repeat(40);instrumentHttp(app,"outage",{secret});
    app.get("/ok",async()=>({ok:true}));
    assert.equal((await app.inject("/ok")).statusCode,200);
    await flushTelemetry();
    const metrics=await app.inject({url:"/observability/metrics",headers:{authorization:"Bearer "+secret}});
    const line=metrics.body.split("\\n").find(line=>line.startsWith("dsh_observability_export_errors{"));
    assert.ok(Number(line?.split(" ").at(-1))>0);
    assert.equal((await app.inject("/ok")).statusCode,200);
    await app.close();await shutdownTelemetry();console.log("collector-outage-pass");
  `;
  const result=await promisify(execFile)(process.execPath,["--input-type=module","-e",code],{cwd:new URL("../",import.meta.url),timeout:15000});
  assert.match(result.stdout,/collector-outage-pass/);
});

test("可观测性：知识服务早期过载拒绝仍有 trace 和耗时指标",async t=>{
  const previous=process.env.OBS_METRICS_SECRET;process.env.OBS_METRICS_SECRET=secret;
  const app=createKnowledgeApp({sources:sourceRegistry({sources:[]}),maxInFlight:0,authorize:async()=>{throw new Error("Authorization must not be reached");}});
  if(previous===undefined)delete process.env.OBS_METRICS_SECRET;else process.env.OBS_METRICS_SECRET=previous;
  t.after(()=>app.close());
  const response=await app.inject({method:"POST",url:"/execution/v1/tools",payload:{}});
  assert.equal(response.statusCode,503);assert.match(String(response.headers["x-trace-id"]),/^[a-f0-9]{32}$/);
  const metrics=await app.inject({url:"/observability/metrics",headers:{authorization:"Bearer "+secret}});
  assert.equal(metrics.statusCode,200);
  assert.match(metrics.body,/dsh_http_request_duration_seconds_count\{[^\n]*route="\/execution\/v1\/tools"[^\n]*status="503"[^\n]*\} 1/);
});
test("可观测性：每请求耗时、低基数路由、错误脱敏及指标认证",async t=>{
  const records:Record<string,unknown>[]=[],app=Fastify();t.after(()=>app.close());
  instrumentHttp(app,"test",{secret,onRecord:r=>records.push(r)});
  app.get("/items/:id",async()=>{await observed("db.fake",async()=>{});return {ok:true};});
  app.get("/fail",async()=>{throw new Error("password=DO_NOT_LOG_TOKEN");});
  const response=await app.inject("/items/private-user?token=DO_NOT_LOG_TOKEN");
  assert.equal(response.statusCode,200);assert.match(String(response.headers["x-trace-id"]),/^[a-f0-9]{32}$/);
  await app.inject("/fail");await app.inject("/unknown-private-resource");
  assert.equal((await app.inject("/observability/metrics")).statusCode,401);
  const metrics=await app.inject({url:"/observability/metrics",headers:{authorization:"Bearer "+secret}});
  assert.equal(metrics.statusCode,200);assert.match(metrics.body,/dsh_http_request_duration_seconds_bucket/);
  assert.match(metrics.body,/route="\/items\/:id"/);assert.doesNotMatch(metrics.body,/private-user|DO_NOT_LOG_TOKEN|unknown-private-resource/);
  assert.equal(records.length,3);assert.equal(records[0]!.status,200);assert.ok(Number(records[0]!.durationMs)>=0);
  assert.doesNotMatch(JSON.stringify(records),/DO_NOT_LOG_TOKEN|private-user/);
  await flushTelemetry();assert.ok(exporter.getFinishedSpans().some(s=>s.name==="GET /items/:id"));
});
test("可观测性：HTTP 传播与异步上下文隔离、客户端全响应体耗时",async t=>{
  const app=Fastify();instrumentHttp(app,"downstream",{secret});
  app.get("/inspect",async()=>({parent:traceparent()}));
  await app.listen({host:"127.0.0.1",port:0});t.after(()=>app.close());
  const addr=app.server.address();assert.ok(addr && typeof addr!=="string");
  const ids=await Promise.all(Array.from({length:5},()=>observed("caller",async()=>{
    const before=traceparent()!;
    const result=await observedFetch(`http://127.0.0.1:${addr.port}/inspect`);const data=await result.json() as {parent:string};
    assert.equal(data.parent.split("-")[1],before.split("-")[1]);assert.equal(traceparent(),before);return before;
  })));
  assert.equal(new Set(ids.map(id=>id.split("-")[1])).size,5);
});
test("可观测性：异常只暴露固定分类、指纹与仓库栈位置",()=>{
  const error=new Error("secret password=KEEP_PRIVATE");
  error.stack="Error: KEEP_PRIVATE\n at f (D:\\code\\dsh\\dsh-agent-chat\\dist\\app.js:12:5)";
  const safe=safeError(error);assert.doesNotMatch(JSON.stringify(safe),/KEEP_PRIVATE|D:|password/);
  assert.deepEqual(safe.locations,["dsh-agent-chat/dist/app.js:12:5"]);
});

test("可观测性：SSE 不混入 HTTP P99，断开计数且在途数归零",async t=>{
  const app=Fastify();const records:Record<string,unknown>[]=[];
  instrumentHttp(app,"stream-test",{secret,onRecord:r=>records.push(r)});
  app.get("/events/:id",(_req,reply)=>{reply.hijack();reply.raw.writeHead(200,{"content-type":"text/event-stream"});reply.raw.write("data: ready\n\n");});
  app.get("/slow",async(_req,reply)=>{reply.hijack();});
  await app.listen({host:"127.0.0.1",port:0});t.after(()=>app.close());
  const addr=app.server.address() as {port:number};
  await new Promise<void>((resolve,reject)=>{const request=http.get(`http://127.0.0.1:${addr.port}/events/private`,response=>{response.once("data",()=>{response.destroy();resolve();});});request.on("error",reject);});
  await new Promise<void>(resolve=>{const request=http.get(`http://127.0.0.1:${addr.port}/slow`);request.on("error",()=>resolve());setTimeout(()=>request.destroy(),30);});
  await new Promise(r=>setTimeout(r,30));
  const metrics=await app.inject({url:"/observability/metrics",headers:{authorization:"Bearer "+secret}});
  assert.match(metrics.body,/dsh_http_stream_duration_seconds_count\{[^\n]*route="\/events\/:id"[^\n]*\} 1/);
  assert.doesNotMatch(metrics.body,/dsh_http_request_duration_seconds_count\{[^\n]*route="\/events/);
  assert.match(metrics.body,/dsh_http_in_flight\{[^\n]*\} 0/);assert.equal(records.length,2);assert.ok(records.every(r=>r.outcome==="aborted"));
});

test("可观测性：请求日志持久化与轮转不包含密钥或原始异常",async t=>{
  const directory=await mkdtemp(join(tmpdir(),"dsh-observability-")),oldDir=process.env.OBS_LOG_DIR,oldName=process.env.OBS_SERVICE_NAME;
  process.env.OBS_LOG_DIR=directory;process.env.OBS_SERVICE_NAME="log-test";
  t.after(async()=>{if(oldDir===undefined)delete process.env.OBS_LOG_DIR;else process.env.OBS_LOG_DIR=oldDir;if(oldName===undefined)delete process.env.OBS_SERVICE_NAME;else process.env.OBS_SERVICE_NAME=oldName;await rm(directory,{recursive:true,force:true});});
  await writeFile(join(directory,"log-test.jsonl"),Buffer.alloc(10*1024*1024,32));
  await assert.rejects(observed("test.operation",async()=>{throw new Error("NEVER_RECORD_API_KEY");}));
  await flushTelemetry();const content=await readFile(join(directory,"log-test.jsonl"),"utf8");
  assert.match(content,/diagnostic/);assert.match(content,/fingerprint/);assert.doesNotMatch(content,/NEVER_RECORD_API_KEY/);
  assert.equal((await readFile(join(directory,"log-test.jsonl.1"))).length,10*1024*1024);
});

test("可观测性：异步消费后 Trace 上下文持久化并随任务领取恢复",async t=>{
  const {pg,db}=await serviceDatabase("run_control");t.after(()=>pg.close());const repository=new RunRepository(db);
  let parent:string|undefined;await observed("submit",async()=>{parent=traceparent();});
  const messageId=randomUUID(),input={eventId:randomUUID(),eventType:"conversation.message.accepted.v1",producer:"dsh-agent-chat",tenantId:alice.tenantId,ownerUid:alice.uid,sessionId:randomUUID(),subjectId:messageId,occurredAt:new Date().toISOString(),traceId:randomUUID(),traceparent:parent,payload:{messageId}};
  let acknowledged=false;await processRequest(repository,{seq:1,subject:requestSubject,json:()=>input,ack(){acknowledged=true;},nak(){throw new Error("Unexpected retry");}});
  assert.ok(acknowledged);const claim=await new RunRepository(db).claim("observability-worker");assert.ok(claim?.traceparent);
  assert.equal(claim.traceparent.split("-")[1],parent!.split("-")[1]);assert.notEqual(claim.traceparent,parent);
  await observed("agent.restore",async()=>{assert.equal(traceparent()!.split("-")[1],parent!.split("-")[1]);},{},claim.traceparent);
  await flushTelemetry();const spans=exporter.getFinishedSpans();assert.ok(spans.some(s=>s.name==="queue.consume" && s.spanContext().traceId===parent!.split("-")[1]));
});

test("可观测性：公网入口忽略外部 Trace 父节点，非法父节点不能注入日志",async t=>{
  const app=Fastify();instrumentHttp(app,"edge",{trustParent:false});t.after(()=>app.close());app.get("/",async()=>({ok:true}));
  const trace="a".repeat(32),response=await app.inject({url:"/",headers:{traceparent:`00-${trace}-${"b".repeat(16)}-01`}});
  assert.notEqual(response.headers["x-trace-id"],trace);
  const network=new TypeError("private endpoint",{cause:Object.assign(new Error("private credential"),{code:"ECONNREFUSED"})});assert.equal(safeError(network).code,"ECONNREFUSED");
});
