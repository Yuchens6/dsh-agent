// Opt-in actual local BFF / PostgreSQL / S3 validation. Synthetic project files only; no LLM calls.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { state, settings } from "./platform.mjs";
import { webLogin, webRequest } from "./web-client.mjs";
assert.deepEqual(process.argv.slice(2), ["--local-write"], "Usage: project-smoke-test.mjs --local-write (retains two synthetic projects and files)");
const report = { checkedAt: new Date().toISOString(), complete: false, projects: [], modelCallsRequested: 0 };
let owner, other;
async function api(login, method, path, body, key, expected = 200) {
  const response = await webRequest(login, method, "/api/v1" + path, body, key ? { "idempotency-key": key } : {});
  assert.equal(response.status, expected, `${method} ${path}: HTTP ${response.status}`); return response.json();
}
try {
  const config = await settings(), ownerIndex = config.users.findIndex(user => user.username === "studio-admin"); assert.ok(ownerIndex >= 0);
  owner = await webLogin(ownerIndex); other = await webLogin(config.users.findIndex((_user, i) => i !== ownerIndex));
  const stamp = randomUUID();
  const aBody = { name: "项目隔离合成验收A", description: "自动化测试，无模型调用；" + stamp }, bBody = { name: "项目隔离合成验收B", description: "自动化测试，无模型调用；" + stamp };
  const a = await api(owner, "POST", "/projects", aBody, stamp + "-a", 201), b = await api(owner, "POST", "/projects", bBody, stamp + "-b", 201);
  report.projects.push({ id: a.id, workspaceId: a.workspaceId }, { id: b.id, workspaceId: b.workspaceId });
  assert.equal((await api(owner, "POST", "/projects", aBody, stamp + "-a", 201)).id, a.id);
  assert.notEqual(a.workspaceId, b.workspaceId);
  for (const [project, content] of [[a, "synthetic-project-A"], [b, "synthetic-project-B"]]) {
    const endpoint = `/workspaces/${project.workspaceId}/file`;
    const written = await api(owner, "PUT", endpoint, { path: "project-validation.txt", content, expectedVersion: null });
    const read = await api(owner, "GET", endpoint + "?path=project-validation.txt");
    assert.equal(read.content, content); assert.equal(read.version, written.version);
    await api(owner, "PUT", endpoint, { path: "project-validation.txt", content: "must-not-overwrite", expectedVersion: null }, undefined, 409);
    await api(other, "GET", `/projects/${project.id}`, undefined, undefined, 404);
    await api(other, "GET", endpoint + "?path=project-validation.txt", undefined, undefined, 404);
    assert.equal((await api(owner, "GET", `/sessions?projectId=${project.id}&limit=20`)).items.length, 0);
  }
  const renamed = await api(owner, "PATCH", `/projects/${a.id}`, { name: "项目隔离合成验收A（已验证）", expectedRevision: a.revision });
  assert.equal(renamed.workspaceId, a.workspaceId); assert.equal(renamed.description, a.description);
  report.complete = true;
} finally {
  for (const login of [owner, other]) if (login) { const response = await webRequest(login, "POST", "/auth/logout", {}); await response.body?.cancel(); }
  await mkdir(resolve(state, "test-reports"), { recursive: true });
  await writeFile(resolve(state, "test-reports/project-smoke-latest.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(report));
}
