import { createHash } from "node:crypto";
import { SkillUpload, SkillSummary, SkillUpdate, SkillRevision, SkillSnapshot, type Principal } from "@dsh-agent/contracts";
import type { Database } from "./database.js";
import { CatalogError, CatalogRepository } from "./repository.js";
import { parseSkillArchive } from "./skill-package.js";
import type { SkillStorage } from "./skill-storage.js";
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const columns = "s.id,s.tenant_id,s.owner_uid,s.slug,s.active,s.deleted,s.revision,v.*";
const summary = (row: Record<string, unknown>, actor: Principal) => SkillSummary.parse({
  id: row.id, version: row.version, slug: row.slug, name: row.name, description: row.description,
  visibility: row.visibility, active: row.active, deleted: row.deleted, revision: row.revision, digest: row.digest,
  fileCount: row.file_count, createdAt: new Date(row.created_at as string).toISOString(), canManage: row.owner_uid === actor.uid,
});
export class SkillRepository {
  constructor(private db: Database, private blobs: SkillStorage) {}
  async list(actor: Principal) {
    const rows = (await this.db.query(`/* dsh-cache:catalog.skills,catalog.skill_versions */ SELECT ${columns} FROM catalog.skills s JOIN catalog.skill_versions v ON v.skill_id=s.id AND v.version=s.latest_version
      WHERE s.tenant_id=$1 AND (s.owner_uid=$2 OR (v.visibility='tenant' AND s.active AND NOT s.deleted)) ORDER BY s.id LIMIT 201`, [actor.tenantId, actor.uid])).rows;
    if (rows.length > 200) throw new CatalogError(429, "QUOTA_EXCEEDED");
    return { enabled: true, items: rows.map(row => summary(row, actor)) };
  }
  private async row(actor: Principal, id: string, version: number) {
    const row = (await this.db.query(`SELECT ${columns} FROM catalog.skills s JOIN catalog.skill_versions v ON v.skill_id=s.id
      WHERE s.id=$1 AND v.version=$2 AND s.tenant_id=$3 AND NOT s.deleted AND (s.owner_uid=$4 OR (v.visibility='tenant' AND s.active))`,
    [id, version, actor.tenantId, actor.uid])).rows[0];
    if (!row) throw new CatalogError(404, "NOT_FOUND");
    return row;
  }
  async get(actor: Principal, id: string, version: number) {
    const row = await this.row(actor, id, version);
    const bytes = await this.blobs.get(String(row.blob_key), Number(row.bytes));
    if (digest(bytes) !== row.digest) throw new CatalogError(503, "DEPENDENCY_UNAVAILABLE");
    const document = await parseSkillArchive(bytes);
    // Recheck visibility/state after I/O. Never cache packages across principals.
    const current = await this.row(actor, id, version);
    return { skill: summary(current, actor), package: document };
  }
  async publish(actor: Principal, input: unknown) {
    const data = SkillUpload.parse(input);
    if (data.visibility === "tenant" && !actor.roles.includes("tenant-admin")) throw new CatalogError(403, "FORBIDDEN");
    const bytes = Buffer.from(data.archiveBase64, "base64");
    if (bytes.toString("base64") !== data.archiveBase64) throw new CatalogError(400, "INVALID_REQUEST");
    const pack = await parseSkillArchive(bytes), hash = digest(bytes);
    if (pack.name !== data.slug) throw new CatalogError(400, "INVALID_REQUEST");
    const id = "skill-" + digest(JSON.stringify([actor.tenantId, actor.uid, data.slug])).slice(0, 40), version = data.expectedVersion + 1;
    const requestHash = digest(JSON.stringify({ visibility: data.visibility, hash }));
    return this.db.transaction(async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["skill:" + actor.tenantId]);
      const current = (await tx.query("SELECT * FROM catalog.skills WHERE id=$1", [id])).rows[0];
      const sameName = (await tx.query("SELECT id FROM catalog.skills WHERE tenant_id=$1 AND slug=$2", [actor.tenantId, data.slug])).rows[0];
      if (sameName && sameName.id !== id) throw new CatalogError(409, "SKILL_NAME_CONFLICT");
      if (current?.deleted) throw new CatalogError(409, "INVALID_STATE");
      const old = (await tx.query("SELECT request_hash FROM catalog.skill_versions WHERE skill_id=$1 AND version=$2", [id, version])).rows[0];
      if (old) {
        if (old.request_hash !== requestHash) throw new CatalogError(409, data.expectedVersion === 0 ? "SKILL_NAME_CONFLICT" : "VERSION_CONFLICT");
      } else {
        if (Number(current?.latest_version ?? 0) !== data.expectedVersion) throw new CatalogError(409, "VERSION_CONFLICT");
        const count = Number((await tx.query("SELECT count(*)::int AS count FROM catalog.skills WHERE tenant_id=$1", [actor.tenantId])).rows[0]!.count);
        if ((!current && count >= 100) || version > 20) throw new CatalogError(429, "QUOTA_EXCEEDED");
        // Content-addressed, immutable objects: exact lost-response retries do not upload another object.
        const key = `skill-packages/${id}/v${version}/${hash}.zip`;
        await this.blobs.put(key, bytes);
        await tx.query("INSERT INTO catalog.skills(id,tenant_id,owner_uid,slug,latest_version) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET latest_version=$5,revision=catalog.skills.revision+1",
          [id, actor.tenantId, actor.uid, data.slug, version]);
        await tx.query("INSERT INTO catalog.skill_versions(skill_id,version,visibility,name,description,digest,blob_key,bytes,file_count,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [id, version, data.visibility, pack.name, pack.description, hash, key, bytes.length, pack.resources.length + 1, requestHash]);
      }
      const row = (await tx.query(`SELECT ${columns} FROM catalog.skills s JOIN catalog.skill_versions v ON v.skill_id=s.id WHERE s.id=$1 AND v.version=$2`, [id, version])).rows[0]!;
      return summary(row, actor);
    });
  }
  async update(actor: Principal, id: string, input: unknown) {
    const data = SkillUpdate.parse(input);
    return this.db.transaction(async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["skill:" + actor.tenantId]);
      const row = (await tx.query("SELECT * FROM catalog.skills WHERE id=$1 AND tenant_id=$2 AND owner_uid=$3 FOR UPDATE", [id, actor.tenantId, actor.uid])).rows[0];
      if (!row || row.deleted) throw new CatalogError(404, "NOT_FOUND");
      if (Number(row.revision) !== data.expectedRevision) throw new CatalogError(409, "VERSION_CONFLICT");
      await tx.query("UPDATE catalog.skills SET active=$2,revision=revision+1 WHERE id=$1", [id, data.active]);
      return summary((await tx.query(`SELECT ${columns} FROM catalog.skills s JOIN catalog.skill_versions v ON v.skill_id=s.id AND v.version=s.latest_version WHERE s.id=$1`, [id])).rows[0]!, actor);
    });
  }
  async lifecycle(actor: Principal, id: string, input: unknown, deleted: boolean) {
    const data = SkillRevision.parse(input);
    return this.db.transaction(async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["skill:" + actor.tenantId]);
      const row = (await tx.query("SELECT * FROM catalog.skills WHERE id=$1 AND tenant_id=$2 AND owner_uid=$3 FOR UPDATE", [id, actor.tenantId, actor.uid])).rows[0];
      if (!row) throw new CatalogError(404, "NOT_FOUND");
      const revision = Number(row.revision);
      // Exact lifecycle replay after a lost response; it never reapplies an intervening change.
      if (!(row.deleted === deleted && revision === data.expectedRevision + 1)) {
        if (revision !== data.expectedRevision) throw new CatalogError(409, "VERSION_CONFLICT");
        if (row.deleted !== deleted) await tx.query("UPDATE catalog.skills SET deleted=$2,active=false,revision=revision+1 WHERE id=$1", [id, deleted]);
      }
      return summary((await tx.query(`SELECT ${columns} FROM catalog.skills s JOIN catalog.skill_versions v ON v.skill_id=s.id AND v.version=s.latest_version WHERE s.id=$1`, [id])).rows[0]!, actor);
    });
  }
  async resolve(actor: Principal, definitionId: string, version: number) {
    const definition = await new CatalogRepository(this.db).get(actor, definitionId, version);
    const policy = definition.skillLibrary ?? { mode: "auto" as const };
    if (policy.mode === "off") return { items: [] };
    const selected = policy.mode === "selected" ? policy.skills : (await this.list(actor)).items.filter(item => item.active);
    if (selected.length > 20) throw new CatalogError(429, "QUOTA_EXCEEDED");
    const names = new Set(definition.skills.map(skill => skill.name ?? skill.id)), items = [];
    for (const ref of selected) {
      const { skill, package: pack } = await this.get(actor, ref.id, ref.version);
      if (!skill.active) throw new CatalogError(404, "NOT_FOUND");
      if (names.has(pack.name)) throw new CatalogError(409, "VERSION_CONFLICT");
      names.add(pack.name); items.push({ ...pack, id: skill.id, version: skill.version, digest: skill.digest });
    }
    // Frozen selection is authoritative only after all blob I/O and final authorization checks.
    await new CatalogRepository(this.db).get(actor, definitionId, version);
    for (const ref of selected) if (!(await this.row(actor, ref.id, ref.version)).active) throw new CatalogError(404, "NOT_FOUND");
    if (Buffer.byteLength(JSON.stringify(items)) > 2 * 1024 * 1024) throw new CatalogError(429, "QUOTA_EXCEEDED");
    return SkillSnapshot.parse({ items });
  }
}
