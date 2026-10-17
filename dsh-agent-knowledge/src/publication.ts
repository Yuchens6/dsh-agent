import { createHash } from "node:crypto";
import { z } from "zod";
import { IdentityId } from "@dsh-agent/contracts";
import { Corpus, publishCorpus } from "./corpus.js";
import type { Database } from "./database.js";

const fields = Corpus.shape;
const evidence = z.array(IdentityId).max(32).default([]);
// Corpus remains the backwards-compatible database import format. This is the authoring format.
export const Annotation = z.object({ schemaVersion: z.literal(1), id: fields.id, version: fields.version,
  documents: fields.documents, records: fields.records,
  entities: z.array(fields.entities.unwrap().element.extend({ evidence }).strict()).max(10000).default([]),
  relationships: z.array(fields.relationships.unwrap().element.extend({ evidence }).strict()).max(20000).default([]),
}).strict().superRefine((value, ctx) => {
  const base = Corpus.safeParse(stripAnnotations(value));
  if (!base.success) for (const issue of base.error.issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
  const documents = new Set(value.documents.map(row => row.id));
  for (const key of ["entities", "relationships"] as const) value[key].forEach((row, i) => {
    if (new Set(row.evidence).size !== row.evidence.length || row.evidence.some(id => !documents.has(id))) {
      ctx.addIssue({ code: "custom", path: [key, i, "evidence"], message: "Evidence must reference distinct documents in this corpus" });
    }
  });
});
export type Annotation = z.infer<typeof Annotation>;
function stripAnnotations(value: { id: string; version: number; documents: unknown[]; records: unknown[];
  entities: { evidence: string[] }[]; relationships: { evidence: string[] }[] }) {
  return { id: value.id, version: value.version, documents: value.documents, records: value.records,
    entities: value.entities.map(({ evidence: _, ...row }) => row), relationships: value.relationships.map(({ evidence: _, ...row }) => row) };
}
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonicalJson((value as Record<string, unknown>)[key])).join(",") + "}";
  return JSON.stringify(value);
}
export const digestOf = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
export function normalizeAnnotation(raw: unknown): Annotation {
  if (Buffer.byteLength(JSON.stringify(raw)) > 16 * 1024 * 1024) throw new Error("ANNOTATION_TOO_LARGE");
  // Older approved corpus files remain valid inputs; unknown fields still fail closed.
  const value = typeof raw === "object" && raw !== null && !("schemaVersion" in raw)
    ? { ...Corpus.parse(raw), schemaVersion: 1 } : raw;
  const parsed = Annotation.parse(value);
  for (const key of ["documents", "records", "entities", "relationships"] as const) parsed[key].sort((a, b) => a.id.localeCompare(b.id, "en"));
  for (const row of parsed.entities) { row.aliases.sort(); row.evidence.sort(); }
  for (const row of parsed.relationships) row.evidence.sort();
  if (!parsed.documents.length && !parsed.records.length && !parsed.entities.length) throw new Error("EMPTY_ANNOTATION");
  return parsed;
}
export type LightRagData = {
  chunks: { content: string; source_id: string; file_path: string; chunk_order_index: number }[];
  entities: { entity_name: string; entity_type: string; description: string; source_id: string; file_path: string }[];
  relationships: { src_id: string; tgt_id: string; description: string; keywords: string; weight: number; source_id: string; file_path: string }[];
};
export function preparePublication(raw: unknown) {
  const annotation = normalizeAnnotation(raw), digest = digestOf(annotation);
  // Bounded identifier, independent of filesystem paths and author-supplied names.
  const releaseId = "kg_" + digestOf({ corpus: annotation.id }).slice(0, 16) + "_v" + annotation.version + "_a1_" + digest.slice(0, 24);
  const postgres = Corpus.parse({ ...stripAnnotations(annotation), id: releaseId });
  const lightrag: LightRagData = { chunks: [], entities: [], relationships: [] };
  const mapping: { kind: "entity" | "relationship"; id: string; upstreamName: string; evidence: string[] }[] = [];
  function chunk(id: string, value: unknown) {
    const content = canonicalJson(value), source_id = releaseId + "_" + id;
    lightrag.chunks.push({ content, source_id, file_path: source_id, chunk_order_index: lightrag.chunks.length });
    return { source_id, file_path: source_id };
  }
  for (const document of annotation.documents) {
    // Split by Unicode code points: no half-surrogate output and no manual chunking required.
    const points = Array.from(document.content);
    for (let i = 0; i < points.length; i += 2000) chunk("d_" + document.id + "_" + i / 2000,
      { kind: "document", id: document.id, title: document.title, part: i / 2000, content: points.slice(i, i + 2000).join("") });
  }
  for (const record of annotation.records) {
    const points = Array.from(canonicalJson(record));
    for (let i = 0; i < points.length; i += 2000) chunk("s_" + record.id + "_" + i / 2000,
      { kind: "record", id: record.id, title: record.title, part: i / 2000, content: points.slice(i, i + 2000).join("") });
  }
  const names = new Map<string, string>(), labels = new Map(annotation.entities.map(entity => [entity.id, entity.name]));
  for (const entity of annotation.entities) {
    // Stable safe keys avoid upstream name normalization merging two distinct same-name entities.
    const name = "ENTITY_" + digestOf([annotation.id, entity.id]).slice(0, 32); names.set(entity.id, name);
    const source = chunk("e_" + entity.id, { kind: "entity", ...entity });
    lightrag.entities.push({ entity_name: name, entity_type: entity.type || "PLATFORM_ENTITY", description: canonicalJson({ format: "dsh-knowledge-v1", kind: "entity", ...entity }), ...source });
    mapping.push({ kind: "entity", id: entity.id, upstreamName: name, evidence: entity.evidence });
  }
  for (const relation of annotation.relationships) {
    // Reify every directed fact. LightRAG's undirected pair edges must not overwrite parallel,
    // reversed or self-loop facts. Direction and predicate remain explicit in the fact evidence.
    const name = "FACT_" + digestOf([annotation.id, relation.id]).slice(0, 32);
    const source = chunk("r_" + relation.id, { kind: "relationship", ...relation,
      sourceName: labels.get(relation.source)!, targetName: labels.get(relation.target)! });
    const description = canonicalJson({ format: "dsh-knowledge-v1", kind: "relationship", ...relation,
      sourceName: labels.get(relation.source)!, targetName: labels.get(relation.target)! });
    lightrag.entities.push({ entity_name: name, entity_type: "PLATFORM_DIRECTED_FACT", description, ...source });
    const from = names.get(relation.source)!, to = names.get(relation.target)!;
    lightrag.relationships.push({ src_id: from, tgt_id: name, description: "subject: " + description, keywords: relation.relation, weight: 1, ...source });
    if (from !== to) lightrag.relationships.push({ src_id: name, tgt_id: to, description: "object: " + description, keywords: relation.relation, weight: 1, ...source });
    mapping.push({ kind: "relationship", id: relation.id, upstreamName: name, evidence: relation.evidence });
  }
  if (Buffer.byteLength(canonicalJson(lightrag)) > 64 * 1024 * 1024) throw new Error("GENERATED_PACKAGE_TOO_LARGE");
  const manifest = { format: "dsh-knowledge-publication", schemaVersion: 1, adapterVersion: 1,
    corpusId: annotation.id, version: annotation.version, digest, releaseId, lightragVersion: "1.5.7",
    files: { "annotation.json": digestOf(annotation), "postgres.json": digestOf(postgres), "lightrag.json": digestOf(lightrag), "mapping.json": digestOf(mapping) },
    counts: { documents: annotation.documents.length, records: annotation.records.length, entities: annotation.entities.length, relationships: annotation.relationships.length },
    warnings: ["LightRAG uses reified directed facts; graph hops and ranking differ from PostgreSQL.",
      "Records become text evidence in LightRAG; structured filters are not supported there.",
      "Evidence links are preserved in the annotation archive and generated evidence; they are not a cross-backend citation API."] };
  return { manifest, annotation, postgres, lightrag, mapping };
}
export type Publication = ReturnType<typeof preparePublication>;

export async function publishPostgres(db: Database, publication: Publication) {
  // Rebuild from the source of truth rather than trusting a supplied/generated SQL payload.
  const checked = preparePublication(publication.annotation);
  if (canonicalJson(checked) !== canonicalJson(publication)) throw new Error("PUBLICATION_INTEGRITY_ERROR");
  const result = await publishCorpus(db, checked.postgres);
  const counts = (await db.query("SELECT (SELECT count(*) FROM knowledge.documents WHERE corpus_id=$1) AS documents, (SELECT count(*) FROM knowledge.records WHERE corpus_id=$1) AS records, (SELECT count(*) FROM knowledge.entities WHERE corpus_id=$1) AS entities, (SELECT count(*) FROM knowledge.relationships WHERE corpus_id=$1) AS relationships", [checked.manifest.releaseId])).rows[0]!;
  for (const [key, expected] of Object.entries(checked.manifest.counts)) if (Number(counts[key]) !== expected) throw new Error("POSTGRES_VERIFICATION_FAILED");
  return { backend: "postgres" as const, state: "verified" as const, corpusId: result.id, unchanged: result.unchanged };
}
