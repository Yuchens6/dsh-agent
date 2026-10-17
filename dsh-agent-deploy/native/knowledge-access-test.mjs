// Explicitly opt-in live-model verification through the same cookie BFF used by the browser.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { settings, state } from "./platform.mjs";
import { webLogin, webRequest, webOrigin } from "./web-client.mjs";
import { parseFrames } from "../../dsh-agent-web/public/model.mjs";

const args = process.argv.slice(2), resumeAdminRun = args[1] === "--resume-admin-run" ? args[2] : undefined;
assert.ok(args[0] === "--live-model" && (args.length === 1 || args.length === 3 && /^[0-9a-f-]{36}$/.test(resumeAdminRun ?? "")),
  "Usage: knowledge-access-test.mjs --live-model [--resume-admin-run UUID] (uses model quota; creates test conversations)");
const report = { checkedAt: new Date().toISOString(), complete: false, checks: [] };
const aclPath = resolve(state, "knowledge-sources.json");
const digest = async () => createHash("sha256").update(await readFile(aclPath)).digest("hex");
const originalAcl = await digest();
async function api(session, method, path, body) {
  const response = await webRequest(session, method, "/api/v1" + path, body,
    method === "POST" ? { "idempotency-key": randomUUID() } : {});
  assert.ok(response.ok, `Local API ${method} ${path.split("?")[0]} failed: HTTP ${response.status}`);
  return response.json();
}
async function converse(session, conversation, prompt, existingRun) {
  const started = Date.now(), stop = new AbortController(), events = [];
  let firstStatusMs, firstPreviewMs, accepted, runId = existingRun?.id;
  const capability = await api(session, "POST", `/sessions/${conversation.id}/subscription`);
  const response = await fetch(webOrigin + `/events/v1/sessions/${conversation.id}`, {
    headers: { cookie: session.cookie, "x-session-capability": capability.token },
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(140000)]), redirect: "error",
  });
  assert.equal(response.status, 200, "Cookie SSE connection failed");
  try {
    accepted = existingRun ? { id: existingRun.messageId } : await api(session, "POST", `/sessions/${conversation.id}/messages`, { content: prompt });
    const acceptedMs = Date.now() - started, decoder = new TextDecoder(); let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      assert.ok(buffer.length < 1024 * 1024, "Event buffer exceeded bound");
      const parsed = parseFrames(buffer); buffer = parsed.buffer;
      for (const { event } of parsed.frames) {
        if (event.payload?.messageId && event.payload.messageId !== accepted.id) continue;
        if (event.payload?.messageId === accepted.id && event.payload.runId) runId = event.payload.runId;
        if (!runId || event.payload?.runId !== runId) continue;
        events.push(event);
        if (event.eventType === "run.status.v1") firstStatusMs ??= Date.now() - started;
        if (event.eventType === "run.output.preview.v1") firstPreviewMs ??= Date.now() - started;
        if (["run.completed.v1", "run.failed.v1", "run.canceled.v1"].includes(event.eventType)) {
          const run = await api(session, "GET", `/runs/${event.payload.runId}`);
          assert.equal(run.state, "succeeded", `Live test failed: ${run.failureCode}`);
          return { run, events, ...(existingRun ? { resumed: true } : { acceptedMs, firstStatusMs, firstPreviewMs, totalMs: Date.now() - started }) };
        }
      }
    }
    throw new Error("SSE ended before the terminal event");
  } finally { stop.abort(); await response.body?.cancel().catch(() => {}); }
}
try {
  const config = await settings();
  for (const username of ["studio-admin", "local-user"]) {
    const index = config.users.findIndex(user => user.username === username);
    assert.ok(index >= 0, "Expected native account missing");
    const session = await webLogin(index);
    try {
      const registry = JSON.parse((await readFile(aclPath, "utf8")).replace(/^\uFEFF/, ""));
      const allowed = registry.sources.find(source => source.id === "local-handbook")?.readers
        .some(reader => reader.tenantId === "local-dev" && reader.uid === config.users[index].uid);
      assert.equal(allowed, username === "local-user", "This regression fixture expects the original explicit reader ACL");
      const catalog = await api(session, "GET", "/definitions");
      const selected = catalog.items.find(item => item.id === "local-agent"); assert.ok(selected);
      const existingRun = username === "studio-admin" && resumeAdminRun ? await api(session, "GET", `/runs/${resumeAdminRun}`) : undefined;
      const conversation = existingRun ? await api(session, "GET", `/sessions/${existingRun.sessionId}`) : await api(session, "POST", "/sessions", {
        title: `知识权限回归 · ${username} · ${report.checkedAt}`,
        definition: { id: selected.id, version: selected.version },
      });
      assert.ok(conversation.title.startsWith(`知识权限回归 · ${username} ·`), "Refusing to resume a non-test conversation");
      const value = await converse(session, conversation,
        "这是知识库权限修复验收。请使用当前可用的知识检索工具查询本地项目手册，关键词为 数据库 PostgreSQL，说明项目使用什么数据库并标注检索引用；若本轮没有知识检索工具或无法访问，请明确说明无法检索，不要猜测手册内容。不要操作任何工作区文件。回答不超过100字。", existingRun);
      const warnings = value.events.filter(e => e.eventType === "run.status.v1" && e.payload.phase === "warning").map(e => e.payload.code);
      const tools = value.events.filter(e => e.eventType === "run.status.v1" && e.payload.phase === "tool").map(e => e.payload.tool);
      if (allowed) { assert.ok(tools.includes("knowledge.search")); assert.match(value.run.output, /local-handbook:[a-f0-9]{24}/); }
      else { assert.ok(warnings.includes("KNOWLEDGE_SOURCES_FILTERED")); assert.ok(!tools.includes("knowledge.search")); assert.match(value.run.output, /无法|不能|没有|不可用|未.*授权|未.*提供/); }
      assert.ok(!tools.some(name => name.startsWith("workspace.")), "Unexpected workspace operation");
      report.checks.push({ username, sessionId: conversation.id, runId: value.run.id, state: value.run.state,
        warnings, tools, resumed: value.resumed ?? false, acceptedMs: value.acceptedMs, firstStatusMs: value.firstStatusMs, firstPreviewMs: value.firstPreviewMs, totalMs: value.totalMs });
      console.log(JSON.stringify(report.checks.at(-1)));
    } finally { const logout = await webRequest(session, "POST", "/auth/logout", {}); assert.equal(logout.status, 200); await logout.body?.cancel(); }
  }
  assert.equal(await digest(), originalAcl, "Knowledge permissions must not be changed by this test");
  report.complete = true;
} finally {
  await mkdir(resolve(state, "test-reports"), { recursive: true });
  await writeFile(resolve(state, "test-reports/knowledge-access-latest.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify({ complete: report.complete, passed: report.checks.length }));
}
