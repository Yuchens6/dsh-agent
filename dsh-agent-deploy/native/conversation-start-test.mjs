// Opt-in native acceptance test. Uses existing credentials privately and leaves one labeled test conversation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { settings, state } from "./platform.mjs";
import { webLogin, webRequest } from "./web-client.mjs";

assert.deepEqual(process.argv.slice(2), ["--live-model"], "Usage: conversation-start-test.mjs --live-model (uses model quota; creates one test conversation)");
const report = { checkedAt: new Date().toISOString(), complete: false, checks: [] };
let login;
async function request(method, path, body, key, expected = 200) {
  const response = await webRequest(login, method, "/api/v1" + path, body, key ? { "idempotency-key": key } : {});
  assert.equal(response.status, expected, `${method} ${path.split("?")[0]} returned HTTP ${response.status}`);
  return response.json();
}
try {
  const config = await settings(), index = config.users.findIndex(user => user.username === "studio-admin");
  assert.ok(index >= 0, "Existing local studio-admin test account required");
  login = await webLogin(index);
  const catalog = await request("GET", "/definitions");
  const selected = catalog.items.filter(item => item.id === "local-agent").sort((a, b) => b.version - a.version)[0];
  assert.ok(selected, "Expected authorized local-agent definition missing");
  const key = randomUUID(), body = {
    title: `首条消息创建验收 · ${report.checkedAt}`,
    definition: { id: selected.id, version: selected.version },
    content: "这是首条消息创建会话验收。请仅回复“首次创建验收成功”，不要调用任何工具。",
  };
  await request("POST", "/sessions/start", { ...body, content: "   " }, randomUUID(), 400);
  let listed = await request("GET", "/sessions?limit=100");
  assert.ok(!listed.items.some(item => item.title === body.title));
  report.checks.push("空白首条消息返回 400，历史中没有空会话");

  const start = Date.now();
  const accepted = await request("POST", "/sessions/start", body, key, 202);
  report.acceptedMs = Date.now() - start;
  report.sessionId = accepted.session.id;
  report.messageId = accepted.message.id;
  assert.equal(accepted.message.sessionId, accepted.session.id);
  assert.equal(accepted.message.content, body.content);
  assert.equal(accepted.session.agentDefinitionVersion, selected.version);
  report.checks.push("首发返回 202，会话与首条用户消息同时可读，定义版本固定");

  const replays = await Promise.all(Array.from({ length: 4 }, () => request("POST", "/sessions/start", body, key, 202)));
  for (const replay of replays) assert.deepEqual(replay, accepted);
  await request("POST", "/sessions/start", { ...body, content: "不同消息" }, key, 409);
  listed = await request("GET", "/sessions?limit=100");
  assert.equal(listed.items.filter(item => item.title === body.title).length, 1);
  report.checks.push("4 个并发重放返回同一会话和消息，同键变更正文返回 409");

  let runs;
  const deadline = Date.now() + 150000;
  do {
    runs = (await request("GET", `/runs?sessionId=${accepted.session.id}&limit=100`)).items;
    assert.ok(runs.length <= 1, "Duplicate run was created");
    if (runs[0] && ["succeeded", "failed", "canceled"].includes(runs[0].state)) break;
    await delay(1500);
  } while (Date.now() < deadline);
  assert.equal(runs.length, 1, "Expected exactly one run");
  assert.equal(runs[0].state, "succeeded", `Run did not succeed: ${runs[0].failureCode ?? runs[0].state}`);
  assert.match(runs[0].output, /首次创建验收成功/);
  const history = await request("GET", `/sessions/${accepted.session.id}/history?limit=100`);
  assert.equal(history.items.filter(item => item.role === "user").length, 1);
  assert.equal(history.items.filter(item => item.role === "assistant").length, 1);
  report.runId = runs[0].id;
  report.totalMs = Date.now() - start;
  report.checks.push("真实 DSH 模型运行成功，仅一个运行、一条用户消息和一条助手回答");
  report.complete = true;
} finally {
  if (login) {
    const logout = await webRequest(login, "POST", "/auth/logout", {});
    assert.equal(logout.status, 200); await logout.body?.cancel();
  }
  await mkdir(resolve(state, "test-reports"), { recursive: true });
  await writeFile(resolve(state, "test-reports/conversation-start-latest.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(report));
}
