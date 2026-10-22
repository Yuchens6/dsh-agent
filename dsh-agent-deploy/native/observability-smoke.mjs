// Synthetic HTTP only: never calls the model, IAM, or any business database.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import Fastify from "fastify";
import { state } from "./platform.mjs";
import { instrumentHttp, observed, observedFetch, flushTelemetry, shutdownTelemetry, requestLogging } from "../../dsh-agent-observability/dist/index.js";
const config=JSON.parse(await readFile(resolve(state,"observability.json"),"utf8"));
Object.assign(process.env,{OBS_ENABLED:"true",OBS_SERVICE_NAME:"dsh-observability-smoke",OBS_LOG_DIR:resolve(state,"observability/logs"),OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:"http://127.0.0.1:4318/v1/traces"});
const api=Fastify({logController:requestLogging()}),chat=Fastify({logController:requestLogging()});
instrumentHttp(api,"dsh-agent-api",{secret:config.secrets.api,trustParent:false});instrumentHttp(chat,"dsh-agent-chat",{secret:config.secrets.chat});
chat.get("/probe/:id",async()=>observed("db.synthetic",async()=>{await pause(15);return {synthetic:true};}));
api.get("/probe/:id",async()=>{const response=await observedFetch("http://127.0.0.1:8083/probe/synthetic");return response.json();});
api.get("/probe-failure",async()=>{throw new Error("SYNTHETIC_PRIVATE_DETAIL");});
const report={checkedAt:new Date().toISOString(),complete:false,requests:0,checks:[]};
async function prometheus(expr){const url=new URL("http://127.0.0.1:9090/api/v1/query");url.searchParams.set("query",expr);const response=await fetch(url,{signal:AbortSignal.timeout(3000)});assert.equal(response.status,200);const body=await response.json();assert.equal(body.status,"success");return body.data.result;}
try{
  // listen fails rather than replacing an existing service. Run this only with apps stopped.
  await chat.listen({host:"127.0.0.1",port:8083});await api.listen({host:"127.0.0.1",port:8080});
  const deadline=Date.now()+20000;let traceId;
  while(Date.now()<deadline){const response=await fetch("http://127.0.0.1:8080/probe/synthetic");assert.equal(response.status,200);traceId=response.headers.get("x-trace-id");await response.json();report.requests++;await pause(200);}
  const failed=await fetch("http://127.0.0.1:8080/probe-failure");assert.equal(failed.status,500);await failed.body?.cancel();
  await flushTelemetry();await pause(6000);
  const qps=await prometheus('sum(rate(dsh_http_requests_total{service="dsh-agent-api",route="/probe/:id"}[1m]))');
  const p99=await prometheus('histogram_quantile(0.99,sum by(le)(rate(dsh_http_request_duration_seconds_bucket{service="dsh-agent-api",route="/probe/:id"}[1m])))');
  assert.ok(Number(qps[0]?.value[1])>0);assert.ok(Number(p99[0]?.value[1])>0);
  report.qps=Number(qps[0].value[1]);report.p99Seconds=Number(p99[0].value[1]);report.checks.push("real-prometheus-qps-and-p99");
  const response=await fetch("http://127.0.0.1:16686/api/v3/traces/"+traceId,{signal:AbortSignal.timeout(3000)});assert.equal(response.status,200);
  // Jaeger v3 returns newline-delimited OTLP (OpenTelemetry Protocol) response chunks.
  const chunks=(await response.text()).trim().split("\n").map(line=>JSON.parse(line));
  const spans=chunks.flatMap(chunk=>(chunk.result?.resourceSpans ?? []).flatMap(resource=>(resource.scopeSpans ?? []).flatMap(scope=>scope.spans ?? [])));
  assert.ok(spans.length>=4);assert.ok(spans.some(span=>span.name==="db.synthetic"));
  const ids=new Set(spans.map(span=>span.spanId));
  assert.ok(spans.filter(span=>ids.has(span.parentSpanId)).length>=3);report.traceId=traceId;report.spanCount=spans.length;report.checks.push("real-jaeger-http-and-operation-parent-links");
  const log=await readFile(resolve(state,"observability/logs/dsh-observability-smoke.jsonl"),"utf8");
  assert.ok(log.includes(traceId));assert.ok(!log.includes("SYNTHETIC_PRIVATE_DETAIL"));report.checks.push("persistent-correlated-redacted-log");report.complete=true;
}catch(error){report.error={code:error.code ?? "OBSERVABILITY_TEST_FAILED",message:"Synthetic monitoring verification failed; no credentials logged"};process.exitCode=1;}
finally{await api.close();await chat.close();await shutdownTelemetry();await mkdir(resolve(state,"test-reports"),{recursive:true});await writeFile(resolve(state,"test-reports/observability-smoke-latest.json"),JSON.stringify(report,null,2)+"\n",{mode:0o600});console.log(JSON.stringify(report));}
