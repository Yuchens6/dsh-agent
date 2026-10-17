import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseSkillArchive } from "../dsh-agent-catalog/src/skill-package.js";
import { normalizeAnnotation, preparePublication, publishPostgres } from "../dsh-agent-knowledge/src/publication.js";
import { knowledgeDatabase } from "./knowledge-helpers.js";
// @ts-expect-error repository's deterministic example ZIP builder is JavaScript
import { annotationSkillArchive } from "../dsh-agent-deploy/native/build-annotation-skill.mjs";

test("标注技能包：实际上传解析器接受，资源完整且保持默认自动发现／手动调用", async () => {
  const archive = await annotationSkillArchive();
  assert.deepEqual(await readFile(new URL("../docs/examples/knowledge-annotation.zip", import.meta.url)), archive);
  const parsed = await parseSkillArchive(archive);
  assert.equal(parsed.name, "knowledge-annotation");
  assert.deepEqual(parsed.invocation, { modelInvocable: true, userInvocable: true });
  assert.deepEqual(parsed.resources.map(row => row.path), ["assets/example.json", "references/schema.md"]);
  assert.ok(archive.length < 256 * 1024);
  assert.ok(parsed.instructions.length <= 8000);
  assert.ok(parsed.resources.every(row => Buffer.byteLength(row.content) <= 32768));
  // Both named resources are the exact packaged files, not host paths or executable helpers.
  for (const resource of parsed.resources) {
    assert.equal(resource.content, await readFile(new URL("../docs/examples/knowledge-annotation/" + resource.path, import.meta.url), "utf8"));
  }
});
test("标注技能示例：原生标注校验通过，可生成双后端数据且保留计划限定", async () => {
  const parsed = await parseSkillArchive(await annotationSkillArchive());
  const raw = JSON.parse(parsed.resources.find(row => row.path === "assets/example.json")!.content);
  const normalized = normalizeAnnotation(raw), publication = preparePublication(raw);
  assert.equal(normalized.documents.length, 1);
  assert.equal(normalized.entities.length, 3); assert.equal(normalized.relationships.length, 2);
  assert.equal(publication.postgres.relationships.find(row => row.id === "rel-planned-graph")!.relation, "计划接入");
  assert.ok(publication.lightrag.chunks.some(row => row.content.includes("目前尚未上线")));
  for (const row of [...normalized.entities, ...normalized.relationships]) {
    assert.ok(row.evidence.length > 0);
    assert.ok(row.evidence.every(id => normalized.documents.some(document => document.id === id)));
  }
});
test("标注技能示例：PostgreSQL 事务导入幂等，完整新版本保留旧发布", async t => {
  const { pg, db } = await knowledgeDatabase(); t.after(() => pg.close());
  const raw = JSON.parse(await readFile(new URL("../docs/examples/knowledge-annotation/assets/example.json", import.meta.url), "utf8"));
  const first = preparePublication(raw);
  assert.equal((await publishPostgres(db, first)).unchanged, false);
  assert.equal((await publishPostgres(db, first)).unchanged, true);
  const next = structuredClone(raw); next.version++;
  next.entities[0].aliases.push("示例平台");
  const second = preparePublication(next); await publishPostgres(db, second);
  assert.equal(second.manifest.corpusId, first.manifest.corpusId);
  assert.deepEqual(second.annotation.entities.map(row => row.id), first.annotation.entities.map(row => row.id));
  assert.equal(second.annotation.relationships.length, first.annotation.relationships.length);
  assert.equal(Number((await db.query("SELECT count(*) AS n FROM knowledge.corpora")).rows[0]!.n), 2);
});
test("标注输出约束：实体名不能冒充端点标识，不能给记录添加证据或放入发布权限", () => {
  const valid = { schemaVersion: 1, id: "annotators", version: 1, documents: [{ id: "doc", title: "资料", content: "甲系统使用乙数据库。" }],
    entities: [{ id: "a", name: "甲系统", type: "系统", description: "甲" }, { id: "b", name: "乙数据库", type: "数据库", description: "乙" }],
    relationships: [{ id: "r", source: "a", target: "b", relation: "使用", description: "甲使用乙", evidence: ["doc"] }] };
  assert.doesNotThrow(() => normalizeAnnotation(valid));
  for (const invalid of [
    { ...valid, relationships: [{ ...valid.relationships[0], source: "甲系统" }] },
    { ...valid, relationships: [{ ...valid.relationships[0], evidence: ["not-a-real-document"] }] },
    { ...valid, records: [{ id: "row", title: "记录", attributes: { points: 20 }, evidence: ["doc"] }] },
    { ...valid, readers: [{ tenantId: "company", uid: "user" }] },
    { ...valid, backend: "lightrag" },
  ]) assert.throws(() => normalizeAnnotation(invalid));
});
