import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { preparePublication, publishPostgres, canonicalJson } from "../dsh-agent-knowledge/src/publication.js";
import { readPublication, writePublication } from "../dsh-agent-knowledge/src/publication-store.js";
import { knowledgeDatabase } from "./knowledge-helpers.js";
import { publishCorpus } from "../dsh-agent-knowledge/src/corpus.js";
import { retrievalRouter } from "../dsh-agent-knowledge/src/retrieval.js";
import { KnowledgeSearch } from "@dsh-agent/contracts";
import { sourceRegistry } from "../dsh-agent-knowledge/src/sources.js";
import { alice } from "./helpers.js";

const fixture = JSON.parse(await readFile(new URL("../dsh-agent-knowledge/annotation.example.json", import.meta.url), "utf8"));
test("统一标注：规范化、重排幂等、旧语料格式兼容、无后端凭据", () => {
  const pub = preparePublication(fixture), reordered = structuredClone(fixture);
  reordered.entities.reverse(); reordered.relationships.reverse();
  assert.deepEqual(pub, preparePublication(reordered));
  assert.equal(pub.postgres.id, pub.manifest.releaseId);
  assert.equal(pub.mapping.length, fixture.entities.length + fixture.relationships.length);
  const legacy = { id: "old-corpus", version: 1, documents: [{ id: "d", title: "Title", content: "Text" }] };
  assert.equal(preparePublication(legacy).annotation.schemaVersion, 1);
  assert.equal(JSON.stringify(pub).includes("API_KEY"), false);
  assert.notEqual(pub.manifest.releaseId, preparePublication({ ...fixture, id: "other" }).manifest.releaseId);
  assert.notEqual(pub.manifest.releaseId, preparePublication({ ...fixture, version: 2 }).manifest.releaseId);
});
test("统一标注：拒绝重复标识、外部证据、悬空关系、未知字段和不安全文本", () => {
  for (const bad of [
    { ...fixture, entities: [...fixture.entities, fixture.entities[0]] },
    { ...fixture, entities: [{ ...fixture.entities[0], evidence: ["missing"] }] },
    { ...fixture, entities: [{ ...fixture.entities[0], evidence: ["architecture", "architecture"] }] },
    { ...fixture, relationships: [{ ...fixture.relationships[0], target: "missing" }] },
    { ...fixture, backend: "postgres" }, { ...fixture, schemaVersion: 2 },
    { ...fixture, id: "../private" },
    { ...fixture, documents: [{ id: "d", title: "Title", content: "invalid\0text" }] },
    { schemaVersion: 1, id: "empty", version: 1 },
  ]) assert.throws(() => preparePublication(bad));
});
test("LightRAG 编译：同名实体不合并，反向/平行/自环关系不丢失，别名与证据保留", () => {
  const input = structuredClone(fixture);
  input.entities[1].name = input.entities[0].name;
  input.relationships.push({ ...input.relationships[0], id: "parallel", relation: "备份" },
    { ...input.relationships[0], id: "self", target: "platform", relation: "引用自身" });
  const pub = preparePublication(input);
  assert.equal(new Set(pub.lightrag.entities.map(row => row.entity_name)).size, 6);
  const facts = pub.lightrag.entities.filter(row => row.entity_type === "PLATFORM_DIRECTED_FACT");
  assert.equal(facts.length, 4); assert.equal(pub.lightrag.relationships.length, 7);
  const pairs = pub.lightrag.relationships.map(row => [row.src_id, row.tgt_id].sort().join("|"));
  assert.equal(new Set(pairs).size, pairs.length);
  assert.ok(pub.lightrag.chunks.some(row => row.content.includes('"aliases":["平台"]')));
  assert.ok(pub.lightrag.chunks.some(row => row.content.includes('"evidence":["architecture"]')));
  assert.ok(pub.lightrag.relationships.every(row => pub.lightrag.chunks.some(chunk => chunk.source_id === row.source_id)));
  assert.ok(pub.manifest.warnings.length > 0);
});
test("LightRAG 文档自动分片保持 Unicode 完整，原始标注始终可恢复", () => {
  const input = { schemaVersion: 1, id: "unicode", version: 1, documents: [{ id: "d", title: "标题", content: "😀中文".repeat(3000) }] };
  const pub = preparePublication(input);
  assert.ok(pub.lightrag.chunks.length > 1);
  assert.ok(pub.lightrag.chunks.every(row => row.content.isWellFormed()));
  assert.equal(pub.lightrag.chunks.map(row => JSON.parse(row.content).content).join(""), input.documents[0]!.content);
});
test("发布包：只生成不调用后端，文件摘要校验、同版本冲突与篡改拒绝", async t => {
  const root = await mkdtemp(resolve(tmpdir(), "dsh-publication-")); t.after(() => rm(root, { recursive: true, force: true }));
  const pub = preparePublication(fixture), directory = await writePublication(root, pub);
  assert.deepEqual(await readPublication(directory), pub);
  assert.equal(await writePublication(root, pub), directory);
  const changed = preparePublication({ ...fixture, documents: [{ ...fixture.documents[0], content: "changed" }] });
  await assert.rejects(writePublication(root, changed), /ANNOTATION_VERSION_CONFLICT/);
  await writeFile(resolve(directory, "lightrag.json"), "{}");
  await assert.rejects(readPublication(directory), /PUBLICATION_INTEGRITY_ERROR/);
  await assert.rejects(writePublication(root, pub));
});
test("PostgreSQL 发布：独立版本语料、幂等、可检索，旧在线语料不改变", async t => {
  const { pg, db } = await knowledgeDatabase(); t.after(() => pg.close());
  await publishCorpus(db, { id: fixture.id, version: 1, documents: [{ id: "old", title: "旧库", content: "unchanged" }] });
  const pub = preparePublication(fixture);
  assert.equal((await publishPostgres(db, pub)).unchanged, false);
  assert.equal((await publishPostgres(db, pub)).unchanged, true);
  assert.equal((await db.query("SELECT content FROM knowledge.documents WHERE corpus_id=$1", [fixture.id])).rows[0]!.content, "unchanged");
  const registry = sourceRegistry({ sources: [{ id: "test-graph", backend: "postgres", corpusId: pub.manifest.releaseId,
    ragMode: "graph", readers: [{ tenantId: alice.tenantId, uid: alice.uid }] }] });
  const result = await retrievalRouter(db)(registry.resolve("test-graph", alice), KnowledgeSearch.parse({ sourceId: "test-graph", query: "DSH平台", keywords: ["平台"], limit: 10 }), AbortSignal.timeout(5000));
  assert.equal(result.relationships.length, 2); assert.ok(result.chunks.length > 0);
  const next = preparePublication({ ...fixture, version: 2 }); await publishPostgres(db, next);
  assert.equal(Number((await db.query("SELECT count(*) AS n FROM knowledge.corpora")).rows[0]!.n), 3);
  const corrupt = structuredClone(pub); corrupt.postgres.documents[0]!.content = "tampered";
  await assert.rejects(publishPostgres(db, corrupt), /PUBLICATION_INTEGRITY_ERROR/);
});
test("发布 CLI：默认离线准备，凭据缺失在写后端前拒绝，不泄漏敏感值", async t => {
  const root = await mkdtemp(resolve(tmpdir(), "dsh-publication-cli-")); t.after(() => rm(root, { recursive: true, force: true }));
  const source = resolve(root, "input.json"); await writeFile(source, JSON.stringify(fixture));
  const cli = resolve("dsh-agent-knowledge/src/publish.ts"), out = resolve(root, "out");
  const run = (extra: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, ["--import", "tsx", cli, "--file", source, "--out", out, ...extra],
    { encoding: "utf8", env: { ...process.env, KNOWLEDGE_PUBLISH_DATABASE_URL: "", KNOWLEDGE_PUBLISH_EMBEDDING_API_KEY: "", ...env }, timeout: 30000 });
  const prepared = run([]); assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(JSON.parse(prepared.stdout).phase, "prepared");
  const denied = run(["--publish"], { KNOWLEDGE_PUBLISH_EMBEDDING_API_KEY: "sensitive-synthetic-key" });
  assert.equal(denied.status, 1); assert.equal(JSON.parse(denied.stdout).phase, "validate");
  assert.equal((denied.stderr + denied.stdout).includes("sensitive-synthetic-key"), false);
  const invalid = run(["--targets", "postgres,postgres"]); assert.equal(invalid.status, 1);
  assert.equal((await readdir(out)).filter(name => name.startsWith("kg_")).length, 1);
});
test("LightRAG Python 桥：离线假 SDK、持久读回、失败重建、锁与配置冲突", { skip: !process.env.PYTHON_TEST_BIN && "Set PYTHON_TEST_BIN to run the optional SDK bridge contract suite" }, async t => {
  const root = await mkdtemp(resolve(tmpdir(), "dsh-publication-python-")); t.after(() => rm(root, { recursive: true, force: true }));
  const directory = await writePublication(root, preparePublication(fixture));
  const result = spawnSync(process.env.PYTHON_TEST_BIN!, ["-B", resolve("tests/test_publish_lightrag.py"), "--package", directory], { encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, /bridge-contracts-passed/);
});
