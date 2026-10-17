// Opt-in local integration test. Only creates and soft-deletes its own synthetic skill; no model calls.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { settings, state } from "./platform.mjs";
import { webLogin, webRequest } from "./web-client.mjs";
import { skillZip, exampleSkill } from "../../tests/skill-fixture.mjs";
assert.deepEqual(process.argv.slice(2), ["--local-write"], "Usage: skill-management-test.mjs --local-write");
const report = { checkedAt: new Date().toISOString(), complete: false, checks: [] }, logins = [];
let owner, skill;
async function api(login, method, path, body, expected = 200) {
  const response = await webRequest(login, method, "/api/v1" + path, body);
  assert.equal(response.status, expected, `${method} ${path}: HTTP ${response.status}`);
  return response.json();
}
try {
  const config = await settings();
  owner = await webLogin(config.users.findIndex(user => user.username === "studio-admin")); logins.push(owner);
  const member = await webLogin(config.users.findIndex(user => user.username === "isolation-test")); logins.push(member);
  const name = "management-check-" + randomBytes(6).toString("hex");
  const body = { slug: name, visibility: "private", expectedVersion: 0, archiveBase64: skillZip(exampleSkill(name)).toString("base64") };
  skill = await api(owner, "POST", "/skills", body); report.skillId = skill.id;
  assert.equal((await api(owner, "POST", "/skills", body)).id, skill.id);
  assert.equal((await api(member, "POST", "/skills", body, 409)).error.code, "SKILL_NAME_CONFLICT");
  report.checks.push("真实登录与S3发布成功，跨用户同名返回409，原请求重放不重复发布");
  await api(member, "DELETE", `/skills/${skill.id}`, { expectedRevision: skill.revision }, 404);
  const previous = skill.revision;
  skill = await api(owner, "DELETE", `/skills/${skill.id}`, { expectedRevision: previous });
  assert.ok(skill.deleted && !skill.active);
  assert.equal((await api(owner, "DELETE", `/skills/${skill.id}`, { expectedRevision: previous })).revision, skill.revision);
  await api(owner, "GET", `/skills/${skill.id}/versions/1`, undefined, 404);
  assert.ok((await api(owner, "GET", "/skills")).items.find(item => item.id === skill.id)?.deleted);
  report.checks.push("仅所有者可删除，重复删除幂等，删除后正文拒绝访问并进入本人回收站");
  skill = await api(owner, "POST", `/skills/${skill.id}/restore`, { expectedRevision: skill.revision });
  assert.ok(!skill.deleted && !skill.active);
  assert.equal((await api(owner, "GET", `/skills/${skill.id}/versions/1`)).skill.digest, skill.digest);
  report.checks.push("恢复后保持停用，原版本与对象摘要保留");
  report.complete = true;
} finally {
  if (owner && skill) {
    const latest = (await api(owner, "GET", "/skills")).items.find(item => item.id === skill.id);
    if (latest && !latest.deleted) await api(owner, "DELETE", `/skills/${skill.id}`, { expectedRevision: latest.revision });
  }
  for (const login of logins) { const response = await webRequest(login, "POST", "/auth/logout", {}); await response.body?.cancel(); }
  await mkdir(resolve(state, "test-reports"), { recursive: true });
  await writeFile(resolve(state, "test-reports/skill-management-latest.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(report));
}
