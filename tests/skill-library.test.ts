import test from "node:test";
import assert from "node:assert/strict";
import { SignJWT } from "jose";
import { SkillRepository } from "../dsh-agent-catalog/src/skills.js";
import { parseSkillArchive } from "../dsh-agent-catalog/src/skill-package.js";
import { CatalogRepository } from "../dsh-agent-catalog/src/repository.js";
import { createCatalogApp } from "../dsh-agent-catalog/src/app.js";
import { serviceVerifier } from "../dsh-agent-catalog/src/auth.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { serviceClient } from "../dsh-agent-api/src/chat-client.js";
import { serviceDatabase, definition, serviceSecrets } from "./workspace-catalog-helpers.js";
import { alice, bob, otherTenant } from "./helpers.js";
// @ts-expect-error test-only JavaScript ZIP fixture
import { skillZip, exampleSkill } from "./skill-fixture.mjs";
const admin = { ...alice, roles: ["tenant-admin"] };
class Blobs {
  values = new Map<string, Buffer>(); fail = false;
  async put(key: string, bytes: Buffer) { if (this.fail) throw new Error("offline"); this.values.set(key, bytes); }
  async get(key: string, _size: number) { return this.values.get(key)!; }
}
const upload = (name = "independent-review", visibility = "private", expectedVersion = 0) => ({ slug: name, visibility, expectedVersion, archiveBase64: skillZip(exampleSkill(name)).toString("base64") });

test("技能包：标准ZIP、单根目录、元数据和只读资源，拒绝脚本/路径/特殊文件/炸弹/损坏", async () => {
  for (const deflate of [true, false]) {
    const result = await parseSkillArchive(skillZip(exampleSkill(), { deflate }));
    assert.equal(result.name, "independent-review"); assert.equal(result.resources.length, 1);
    assert.deepEqual(result.invocation, { modelInvocable: true, userInvocable: true });
  }
  assert.equal((await parseSkillArchive(skillZip(exampleSkill().map((file: { path: string }) => ({ ...file, path: "independent-review/" + file.path }))))).resources.length, 1);
  const files = exampleSkill();
  const malformed = [Buffer.from("not a zip"), Buffer.alloc(262145), skillZip([{ path: "SKILL.md", content: "missing metadata" }]),
    skillZip([...files, { path: "scripts/run.py", content: "print('hello')" }]),
    skillZip([...files, { path: "../outside.txt", content: "bad" }]), skillZip([...files, { path: "assets/CON.txt", content: "bad" }]),
    skillZip([...files, { path: "assets/link.txt", content: "../secret", mode: 0o120777 }]),
    skillZip([...files, { path: "assets/big.txt", content: "a".repeat(32000) }], { deflate: true }),
    skillZip([...files, { path: "references/checklist.md", content: "duplicate" }]),
    skillZip([...files, { path: "references/Checklist.md", content: "case collision" }]),
    skillZip([{ path: "SKILL.md", content: "---\nname: bad\ndescription: safe\nallowed-tools: bash\n---\nRun bash" }]),
    skillZip([{ path: "SKILL.md", content: "---\nname: &a bad\ndescription: *a\n---\nbody" }]),
    skillZip([...files, { path: "assets/data.txt", content: Buffer.from([0xff]) }])];
  const corrupt = skillZip(files); corrupt[45] ^= 1; malformed.push(corrupt);
  for (const archive of malformed) await assert.rejects(parseSkillArchive(archive), /INVALID_REQUEST/);
});

test("独立技能：个人与租户授权、并发版本重放、内容不可变、停用与工作流策略", async t => {
  const { pg, db } = await serviceDatabase("catalog"); t.after(() => pg.close());
  const blobs = new Blobs(), skills = new SkillRepository(db, blobs), catalog = new CatalogRepository(db);
  await catalog.publish(definition, alice.tenantId, true);
  const values = await Promise.all(Array.from({ length: 3 }, () => skills.publish(alice, upload())));
  const own = values[0]!; assert.equal(new Set(values.map(v => v.id)).size, 1); assert.equal(blobs.values.size, 1);
  assert.equal((await skills.list(bob)).items.length, 0); assert.equal((await skills.list(otherTenant)).items.length, 0);
  await assert.rejects(skills.get(bob, own.id, 1), /NOT_FOUND/);
  await assert.rejects(skills.publish(alice, upload("shared", "tenant")), /FORBIDDEN/);
  const shared = await skills.publish(admin, upload("shared", "tenant"));
  assert.equal((await skills.get(bob, shared.id, 1)).skill.canManage, false);
  assert.equal((await skills.resolve(alice, definition.id, 1)).items.length, 2);
  assert.deepEqual((await skills.resolve(bob, definition.id, 1)).items.map(v => v.name), ["shared"]);
  const conflict = { ...upload(), archiveBase64: skillZip(exampleSkill().map((f: { path: string; content: string }) => ({ ...f, content: f.path === "SKILL.md" ? f.content + " changed" : f.content }))).toString("base64") };
  await assert.rejects(skills.publish(alice, conflict), /SKILL_NAME_CONFLICT/);
  const second = await skills.publish(alice, { ...conflict, expectedVersion: 1 }); assert.equal(second.version, 2);
  assert.equal((await skills.publish(alice, upload())).version, 1); // Lost ACK can replay even after a later publication.
  assert.equal((await skills.get(alice, own.id, 1)).package.instructions.endsWith("changed"), false);
  await assert.rejects(db.query("UPDATE catalog.skill_versions SET name='changed'"), /immutable/);
  await assert.rejects(skills.update(bob, own.id, { active: false, expectedRevision: 2 }), /NOT_FOUND/);
  await assert.rejects(skills.update(alice, own.id, { active: false, expectedRevision: 1 }), /VERSION_CONFLICT/);
  await skills.update(alice, own.id, { active: false, expectedRevision: second.revision });
  assert.equal((await skills.resolve(alice, definition.id, 1)).items.length, 1);
  await catalog.publish({ ...definition, version: 2, skillLibrary: { mode: "off" } }, alice.tenantId, false);
  assert.deepEqual(await skills.resolve(alice, definition.id, 2), { items: [] });
  await catalog.publish({ ...definition, version: 3, skillLibrary: { mode: "selected", skills: [{ id: shared.id, version: 1 }] }, workflow: { steps: [{ id: "answer", instructions: "review", maxTurns: 2, tools: [] }] } }, alice.tenantId, false);
  const frozen = await skills.resolve(bob, definition.id, 3); assert.equal(frozen.items[0]!.version, 1);
  await skills.update(admin, shared.id, { active: false, expectedRevision: 1 });
  await assert.rejects(skills.resolve(bob, definition.id, 3), /NOT_FOUND/); assert.equal(frozen.items[0]!.name, "shared");
});

test("独立技能：上传失败不发布、对象篡改与重名拒绝、读取期间撤销不返回正文", async t => {
  const { pg, db } = await serviceDatabase("catalog"); t.after(() => pg.close());
  const blobs = new Blobs(), skills = new SkillRepository(db, blobs), catalog = new CatalogRepository(db);
  blobs.fail = true; await assert.rejects(skills.publish(alice, upload()), /offline/);
  assert.equal((await skills.list(alice)).items.length, 0); blobs.fail = false;
  const skill = await skills.publish(admin, upload("independent-review", "tenant"));
  await catalog.publish({ ...definition, skills: [{ id: "independent-review", version: 1, instructions: "inline" }] }, alice.tenantId, true);
  await assert.rejects(skills.resolve(alice, definition.id, 1), /VERSION_CONFLICT/);
  const key = [...blobs.values.keys()][0]!, original = blobs.values.get(key)!;
  blobs.values.set(key, Buffer.from("corrupt")); await assert.rejects(skills.get(alice, skill.id, 1), /DEPENDENCY_UNAVAILABLE/); blobs.values.set(key, original);
  const revoking = new SkillRepository(db, { put: blobs.put.bind(blobs), get: async () => { await skills.update(admin, skill.id, { active: false, expectedRevision: 1 }); return original; } });
  await assert.rejects(revoking.get(bob, skill.id, 1), /NOT_FOUND/);
});

test("独立技能 HTTP：公共接口、写权限、服务凭据隔离及输入拒绝", async t => {
  const { pg, db } = await serviceDatabase("catalog"); t.after(() => pg.close());
  const keys = { api: serviceSecrets.apiCatalog, chat: serviceSecrets.chatCatalog, runControl: "run-control-catalog-secret-for-skills-32" };
  const repository = new CatalogRepository(db); await repository.publish(definition, alice.tenantId, true);
  const app = createCatalogApp({ repository, skills: new SkillRepository(db, new Blobs()), ready: async () => {}, authenticate: serviceVerifier(keys),
    authenticateSkills: serviceVerifier(keys, ["dsh-agent-api"]), authenticateSkillExecution: serviceVerifier(keys, ["dsh-agent-run-control"]) });
  const url = await app.listen({ host: "127.0.0.1", port: 0 }); t.after(() => app.close());
  const api = createApiApp({ authenticate: async header => header === "admin" ? admin : header === "bob" ? bob : alice,
    chat: async () => { throw new Error("unused"); }, catalog: serviceClient(url, keys.api, "dsh-agent-catalog") }); t.after(() => api.close());
  assert.equal((await api.inject({ method: "POST", url: "/api/v1/skills", payload: upload("shared", "tenant") })).statusCode, 403);
  const result = await api.inject({ method: "POST", url: "/api/v1/skills", payload: upload() }); assert.equal(result.statusCode, 200, result.body);
  const skill = result.json();
  assert.equal((await api.inject({ url: `/api/v1/skills/${skill.id}/versions/1`, headers: { authorization: "bob" } })).statusCode, 404);
  assert.equal((await api.inject({ url: "/api/v1/skills?tenantId=other" })).statusCode, 400);
  const duplicate = await api.inject({ method: "POST", url: "/api/v1/skills", headers: { authorization: "bob" }, payload: upload() });
  assert.equal(duplicate.statusCode, 409); assert.equal(duplicate.json().error.code, "SKILL_NAME_CONFLICT");
  assert.equal((await api.inject({ method: "DELETE", url: `/api/v1/skills/${skill.id}`, headers: { authorization: "bob" }, payload: { expectedRevision: 1 } })).statusCode, 404);
  const removed = await api.inject({ method: "DELETE", url: `/api/v1/skills/${skill.id}`, payload: { expectedRevision: 1 } });
  assert.equal(removed.statusCode, 200, removed.body); assert.equal(removed.json().deleted, true);
  assert.equal((await api.inject({ url: `/api/v1/skills/${skill.id}/versions/1` })).statusCode, 404);
  const restored = await api.inject({ method: "POST", url: `/api/v1/skills/${skill.id}/restore`, payload: { expectedRevision: removed.json().revision } });
  assert.equal(restored.statusCode, 200, restored.body); assert.equal(restored.json().active, false); assert.equal(restored.json().deleted, false);
  for (const [issuer, key] of [["dsh-agent-chat", keys.chat], ["dsh-agent-run-control", keys.runControl]]) {
    const token = await new SignJWT({ actor: admin }).setProtectedHeader({ alg: "HS256" }).setIssuer(issuer!).setAudience("dsh-agent-catalog").setIssuedAt().setExpirationTime("30s").sign(new TextEncoder().encode(key));
    assert.equal((await app.inject({ method: "POST", url: "/internal/v1/skills", headers: { authorization: "Bearer " + token }, payload: upload() })).statusCode, 401);
    for (const [method, path] of [["DELETE", `/internal/v1/skills/${skill.id}`], ["POST", `/internal/v1/skills/${skill.id}/restore`]] as const)
      assert.equal((await app.inject({ method, url: path, headers: { authorization: "Bearer " + token }, payload: { expectedRevision: 1 } })).statusCode, 401);
  }
});

test("独立技能：租户级同名唯一、不同用户竞争及数据库兜底，不跨租户冲突", async t => {
  const { pg, db } = await serviceDatabase("catalog"); t.after(() => pg.close());
  const blobs = new Blobs(), skills = new SkillRepository(db, blobs);
  const results = await Promise.allSettled([skills.publish(alice, upload()), skills.publish(bob, upload())]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const denied = results.find(r => r.status === "rejected"); assert.ok(denied?.status === "rejected"); assert.match(denied.reason.message, /SKILL_NAME_CONFLICT/);
  assert.equal(blobs.values.size, 1);
  assert.equal((await skills.publish(otherTenant, upload())).name, "independent-review");
  await assert.rejects(db.query("INSERT INTO catalog.skills(id,tenant_id,owner_uid,slug,latest_version) VALUES('bypass',$1,'another-user','independent-review',1)", [alice.tenantId]), /unique|duplicate/);
});

test("独立技能：删除可恢复、只归属人操作、保留历史与名称、修订冲突及冻结隔离", async t => {
  const { pg, db } = await serviceDatabase("catalog"); t.after(() => pg.close());
  const blobs = new Blobs(), skills = new SkillRepository(db, blobs), catalog = new CatalogRepository(db);
  const skill = await skills.publish(admin, upload("removable", "tenant"));
  await catalog.publish({ ...definition, skillLibrary: { mode: "selected", skills: [{ id: skill.id, version: 1 }] } }, alice.tenantId, true);
  const frozen = await skills.resolve(bob, definition.id, 1);
  await assert.rejects(skills.lifecycle(bob, skill.id, { expectedRevision: 1 }, true), /NOT_FOUND/);
  await assert.rejects(skills.lifecycle(otherTenant, skill.id, { expectedRevision: 1 }, true), /NOT_FOUND/);
  const deleted = await skills.lifecycle(admin, skill.id, { expectedRevision: 1 }, true);
  assert.equal(deleted.deleted, true); assert.equal(deleted.active, false); assert.equal(deleted.revision, 2);
  assert.equal((await skills.lifecycle(admin, skill.id, { expectedRevision: 1 }, true)).revision, 2);
  assert.equal((await skills.list(bob)).items.length, 0); assert.equal((await skills.list(admin)).items[0]!.deleted, true);
  await assert.rejects(skills.get(admin, skill.id, 1), /NOT_FOUND/);
  await assert.rejects(skills.resolve(bob, definition.id, 1), /NOT_FOUND/);
  await assert.rejects(skills.update(admin, skill.id, { active: true, expectedRevision: 2 }), /NOT_FOUND/);
  await assert.rejects(skills.publish(admin, upload("removable", "tenant")), /INVALID_STATE/);
  await assert.rejects(skills.publish(bob, upload("removable")), /SKILL_NAME_CONFLICT/);
  assert.equal(frozen.items[0]!.name, "removable");
  assert.equal((await db.query("SELECT count(*)::int AS count FROM catalog.skill_versions")).rows[0]!.count, 1);
  assert.equal(blobs.values.size, 1);
  await assert.rejects(skills.lifecycle(admin, skill.id, { expectedRevision: 1 }, false), /VERSION_CONFLICT/);
  const restored = await skills.lifecycle(admin, skill.id, { expectedRevision: 2 }, false);
  assert.equal(restored.deleted, false); assert.equal(restored.active, false); assert.equal(restored.revision, 3);
  assert.equal((await skills.lifecycle(admin, skill.id, { expectedRevision: 2 }, false)).revision, 3);
  await assert.rejects(skills.lifecycle(admin, skill.id, { expectedRevision: 1 }, true), /VERSION_CONFLICT/);
  await skills.update(admin, skill.id, { active: true, expectedRevision: 3 });
  assert.equal((await skills.resolve(bob, definition.id, 1)).items[0]!.digest, skill.digest);
});
