import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import pg from "pg";
import { settings, state, serviceEnvironment } from "./platform.mjs";
import { webLogin, webRequest } from "./web-client.mjs";
import { skillZip } from "../../tests/skill-fixture.mjs";
assert.deepEqual(process.argv.slice(2), ["--live-model"], "Usage: skill-library-test.mjs --live-model");
const report = { checkedAt: new Date().toISOString(), complete: false, checks: [] }, logins = [];
let uploaded, admin;
async function api(login, method, path, body, expected = 200) {
  const response = await webRequest(login, method, "/api/v1" + path, body, method === "POST" ? { "idempotency-key": randomUUID() } : {});
  assert.equal(response.status, expected, `${method} ${path} failed: HTTP ${response.status}`);
  return response.json();
}
try {
  const config = await settings();
  admin = await webLogin(config.users.findIndex(user => user.username === "studio-admin")); logins.push(admin);
  const member = await webLogin(config.users.findIndex(user => user.username === "isolation-test")); logins.push(member);
  const name = "library-check-" + Date.now().toString(36), base = new URL("../../docs/examples/independent-review/", import.meta.url);
  const files = await Promise.all(["SKILL.md", "references/checklist.md"].map(async path => ({ path, content: (await readFile(new URL(path, base), "utf8")).replaceAll("independent-review", name) })));
  const body = { slug: name, expectedVersion: 0, visibility: "private", archiveBase64: skillZip(files).toString("base64") };
  uploaded = await api(admin, "POST", "/skills", body); report.skillId = uploaded.id;
  assert.equal((await api(admin, "POST", "/skills", body)).id, uploaded.id);
  const detail = await api(admin, "GET", `/skills/${uploaded.id}/versions/1`); assert.equal(detail.package.resources.length, 1);
  assert.ok(!(await api(member, "GET", "/skills")).items.some(item => item.id === uploaded.id));
  await api(member, "GET", `/skills/${uploaded.id}/versions/1`, undefined, 404);
  report.checks.push("真实S3上传、版本重放和读取成功，其他用户列表及正文隔离");
  const def = (await api(admin, "GET", "/definitions")).items.find(item => item.id === "local-agent"); assert.ok(def);
  const conversation = await api(admin, "POST", "/sessions/start", { title: "独立技能库验收 · " + report.checkedAt,
    definition: { id: def.id, version: def.version }, content: `请使用 ${name} 技能审阅这句话：“单次测试成功，所以生产环境能稳定承载一万并发。”请按技能要求读取附带清单，不要操作工作区文件。` }, 202);
  report.sessionId = conversation.session.id;
  let run; const deadline = Date.now() + 150000;
  do {
    run = (await api(admin, "GET", `/runs?sessionId=${conversation.session.id}&limit=100`)).items[0];
    if (run && ["succeeded", "failed", "canceled"].includes(run.state)) break;
    await delay(1500);
  } while (Date.now() < deadline);
  assert.equal(run?.state, "succeeded", `Run failed: ${run?.failureCode ?? run?.state}`); assert.match(run.output, /SKILL-LIBRARY-OK/);
  report.runId = run.id;
  const env = await serviceEnvironment("run-control"), pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
  try {
    const row = (await pool.query("SELECT execution_input FROM run_control.runs WHERE id=$1", [run.id])).rows[0];
    assert.ok(row.execution_input.skillLibrary.some(item => item.id === uploaded.id && item.digest === uploaded.digest));
    const events = (await pool.query("SELECT envelope FROM run_control.outbox WHERE run_id=$1", [run.id])).rows;
    const tools = events.map(row => row.envelope.payload?.tool).filter(Boolean);
    assert.ok(tools.includes("skill") && tools.includes("skill.resource")); report.tools = [...new Set(tools)];
  } finally { await pool.end(); }
  report.checks.push("未编辑智能体，独立技能自动进入冻结快照；真实DSH加载技能和资源并完成回答");
  report.complete = true;
} finally {
  if (uploaded && admin) await api(admin, "PATCH", `/skills/${uploaded.id}`, { active: false, expectedRevision: uploaded.revision });
  for (const login of logins) { const r = await webRequest(login, "POST", "/auth/logout", {}); await r.body?.cancel(); }
  await mkdir(resolve(state, "test-reports"), { recursive: true });
  await writeFile(resolve(state, "test-reports/skill-library-latest.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(report));
}
