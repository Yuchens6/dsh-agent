// Opt-in actual-provider validation, synthetic prompts only. No workspace writes or original-task replay.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import pg from "pg";
import { state, settings, serviceEnvironment } from "./platform.mjs";
import { webLogin, webRequest } from "./web-client.mjs";
assert.deepEqual(process.argv.slice(2), ["--live-model"], "Usage: model-profile-test.mjs --live-model");
const report = { checkedAt: new Date().toISOString(), complete: false, runs: [] };
let login;
async function api(method, path, body, expected = 200) {
  const response = await webRequest(login, method, "/api/v1" + path, body, method === "POST" ? { "idempotency-key": randomUUID() } : {});
  assert.equal(response.status, expected, `${method} ${path}: HTTP ${response.status}`); return response.json();
}
async function wait(sessionId, messageId) {
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    const run = (await api("GET", `/runs?sessionId=${sessionId}&limit=100`)).items.find(item => item.messageId === messageId);
    if (run && ["succeeded", "failed", "canceled"].includes(run.state)) { assert.equal(run.state, "succeeded", run.failureCode || run.state); return run; }
    await delay(1000);
  }
  throw new Error("Synthetic model test exceeded its diagnostic deadline; no task replay performed");
}
try {
  const config = await settings(); login = await webLogin(config.users.findIndex(user => user.username === "studio-admin"));
  // Published history remains accessible; the listing includes both v1 and v2.
  const ref = (await api("GET", "/definitions")).items.filter(item => item.id === "local-agent").sort((a, b) => b.version - a.version)[0]; assert.ok(ref);
  const def = await api("GET", `/definitions/${ref.id}/versions/${ref.version}`);
  assert.equal(def.execution.maxOutputTokens, 393216); assert.equal(def.execution.timeoutSeconds, 3600);
  const first = await api("POST", "/sessions/start", { title: "V4配置合成验收 · " + report.checkedAt, definition: { id: ref.id, version: ref.version },
    content: "不查询知识库，不调用工具，不读取或写入文件。请写一篇约2000个汉字的说明，分八段介绍数据库事务、幂等、可靠消息、重试与并发控制的关系。每段充分说明一个具体场景，最后一行写 MODEL-PROFILE-LONG-OK。" }, 202);
  const run = await wait(first.session.id, first.message.id); assert.ok(run.output.length > 1100); assert.match(run.output, /MODEL-PROFILE-LONG-OK/);
  report.runs.push({ runId: run.id, outputCharacters: run.output.length });
  const second = await api("POST", `/sessions/${first.session.id}/messages`, { content: "不调用工具，不读写文件。本次仅回复 MODEL-PROFILE-HISTORY-OK。" }, 202);
  const continuation = await wait(first.session.id, second.id); assert.match(continuation.output, /MODEL-PROFILE-HISTORY-OK/);
  report.runs.push({ runId: continuation.id, outputCharacters: continuation.output.length });
  const env = await serviceEnvironment("run-control"), pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
  try { const calls = (await pool.query("SELECT final_report FROM run_control.model_calls WHERE run_id=$1", [run.id])).rows;
    const outputTokens = calls.reduce((n, row) => n + (row.final_report?.tokens?.outputTokens || 0), 0); assert.ok(outputTokens > 1024);
    report.outputTokens = outputTokens;
  } finally { await pool.end(); }
  report.complete = true;
} finally {
  if (login) { const response = await webRequest(login, "POST", "/auth/logout", {}); await response.body?.cancel(); }
  await mkdir(resolve(state, "test-reports"), { recursive: true });
  await writeFile(resolve(state, "test-reports/model-profile-test-latest.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(report));
}
