import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { AgentDefinition, DefinitionSummary, IdentityId, type Principal, type ErrorCode } from "@dsh-agent/contracts";
import type { Database, Sql } from "./database.js";
export class CatalogError extends Error {
  constructor(public status: number, public code: ErrorCode) { super(code); }
}
export class CatalogRepository {
  constructor(private db: Database) {}
  async revoke(tenantId: string, id: string, version: number) {
    IdentityId.parse(tenantId); IdentityId.parse(id);
    if (!Number.isSafeInteger(version) || version < 1) throw new CatalogError(400, "INVALID_REQUEST");
    await this.db.transaction(async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [tenantId]);
      // 仅撤销指定租户授权，保留不可变定义；不会撤回其他租户或正在运行的冻结输入。
      await tx.query("DELETE FROM catalog.tenant_definitions WHERE tenant_id=$1 AND definition_id=$2 AND definition_version=$3", [tenantId, id, version]);
    });
    return { revoked: true as const };
  }
  async list(actor: Principal) {
    const result = await this.db.query("/* dsh-cache:catalog.definitions,catalog.tenant_definitions */ SELECT d.document,g.is_default FROM catalog.definitions d " +
      "JOIN catalog.tenant_definitions g ON g.definition_id=d.id AND g.definition_version=d.version " +
      "WHERE g.tenant_id=$1 ORDER BY d.id,d.version LIMIT 101", [actor.tenantId]);
    if (result.rows.length > 100) throw new CatalogError(503, "DEPENDENCY_UNAVAILABLE");
    return { items: result.rows.map(r => {
      const d = AgentDefinition.parse(r.document);
      return DefinitionSummary.parse({ id: d.id, version: d.version, name: d.name,
        ...(d.application ? {application:true} : {}), description: d.description, tools: d.tools, isDefault: r.is_default, kind: d.workflow ? "workflow" : "agent" });
    }) };
  }
  async upgradeCandidate(actor: Principal, id: string, version: number) {
    // One uncached snapshot of both grants. A revoked source cannot be upgraded away.
    const { rows } = await this.db.query(
      "SELECT source.document AS current, target.document AS latest FROM catalog.tenant_definitions g " +
      "JOIN catalog.definitions source ON source.id=g.definition_id AND source.version=g.definition_version " +
      "JOIN catalog.tenant_definitions t ON t.tenant_id=g.tenant_id AND t.definition_id=g.definition_id " +
      "JOIN catalog.definitions target ON target.id=t.definition_id AND target.version=t.definition_version " +
      "WHERE g.tenant_id=$1 AND g.definition_id=$2 AND g.definition_version=$3 ORDER BY t.definition_version DESC LIMIT 1",
      [actor.tenantId, id, version]);
    if (!rows[0]) throw new CatalogError(404, "NOT_FOUND");
    const current = AgentDefinition.parse(rows[0].current), latest = AgentDefinition.parse(rows[0].latest);
    // Only descriptive fields and prompt may change automatically. Future fields default to equality.
    const contract = ({ name, description, systemPrompt, version, compatibleFrom, ...rest }: AgentDefinition) => rest;
    return { definitionId: id, fromVersion: version, targetVersion: latest.version,
      compatible: !latest.application && !latest.objectPolicy && latest.version > version && latest.compatibleFrom?.includes(version) === true &&
        isDeepStrictEqual(contract(current), contract(latest)) };
  }
  async getDefault(actor: Principal) {
    const result = await this.db.query("SELECT d.document FROM catalog.definitions d JOIN catalog.tenant_definitions g " +
      "ON g.definition_id=d.id AND g.definition_version=d.version WHERE g.tenant_id=$1 AND g.is_default", [actor.tenantId]);
    if (!result.rows[0]) throw new CatalogError(404, "NOT_FOUND");
    return AgentDefinition.parse(result.rows[0].document);
  }
  async get(actor: Principal, id: string, version: number) {
    const result = await this.db.query("SELECT d.document FROM catalog.definitions d JOIN catalog.tenant_definitions g " +
      "ON g.definition_id=d.id AND g.definition_version=d.version WHERE g.tenant_id=$1 AND d.id=$2 AND d.version=$3",
      [actor.tenantId, id, version]);
    if (!result.rows[0]) throw new CatalogError(404, "NOT_FOUND");
    return AgentDefinition.parse(result.rows[0].document);
  }
  // The web picker selects the latest granted version per preset. Only advance the
  // tenant-wide default if this preset owns it or no default has been configured.
  async publishPreset(input: unknown, tenantId: string) {
    const preset = this.parsePublication(input, tenantId);
    return this.db.transaction(async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [tenantId]);
      const latest = (await tx.query(
        "SELECT version,document_hash FROM catalog.definitions WHERE id=$1 ORDER BY version DESC LIMIT 1", [preset.id],
      )).rows[0];
      let target = preset;
      if (latest) {
        const current = AgentDefinition.parse({ ...preset, version: Number(latest.version) });
        const hash = createHash("sha256").update(JSON.stringify(current)).digest("hex");
        if (hash === latest.document_hash) {
          // A retry must not restore an explicitly revoked grant.
          const grant = await tx.query(
            "SELECT 1 FROM catalog.tenant_definitions WHERE tenant_id=$1 AND definition_id=$2 AND definition_version=$3",
            [tenantId, current.id, current.version],
          );
          if (!grant.rows.length) throw new CatalogError(404, "NOT_FOUND");
          return current;
        }
        target = AgentDefinition.parse({ ...preset, version: current.version + 1 });
      }
      const currentDefault = (await tx.query(
        "SELECT definition_id FROM catalog.tenant_definitions WHERE tenant_id=$1 AND is_default", [tenantId],
      )).rows[0];
      await this.persist(tx, target, tenantId, !currentDefault || currentDefault.definition_id === target.id);
      return target;
    });
  }
  // Full definitions remain operator-only. Studio uses a separate constrained publishing path.
  private parsePublication(input: unknown, tenantId: string) {
    const definition = AgentDefinition.parse(input);
    IdentityId.parse(tenantId);
    if (new Set(definition.tools).size !== definition.tools.length ||
      new Set(definition.skills.map(s => s.id)).size !== definition.skills.length) throw new CatalogError(400, "INVALID_REQUEST");
    return definition;
  }
  async publish(input: unknown, tenantId: string, makeDefault: boolean) {
    const definition = this.parsePublication(input, tenantId);
    await this.db.transaction(async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [tenantId]);
      await this.persist(tx, definition, tenantId, makeDefault);
    });
    return definition;
  }
  // Caller must hold the tenant advisory lock. Published versions are always immutable.
  async persist(tx: Sql, definition: AgentDefinition, tenantId: string, makeDefault: boolean) {
    const serialized = JSON.stringify(AgentDefinition.parse(definition));
    const hash = createHash("sha256").update(serialized).digest("hex");
      await tx.query("INSERT INTO catalog.definitions(id,version,document,document_hash) VALUES($1,$2,$3,$4) " +
        "ON CONFLICT(id,version) DO NOTHING", [definition.id, definition.version, serialized, hash]);
      const existing = await tx.query("SELECT document_hash FROM catalog.definitions WHERE id=$1 AND version=$2",
        [definition.id, definition.version]);
      if (existing.rows[0]!.document_hash !== hash) throw new CatalogError(409, "VERSION_CONFLICT");
      const count = await tx.query("SELECT count(*)::integer AS count FROM catalog.tenant_definitions WHERE tenant_id=$1 " +
        "AND NOT (definition_id=$2 AND definition_version=$3)", [tenantId, definition.id, definition.version]);
      if (Number(count.rows[0]!.count) >= 100) throw new CatalogError(429, "QUOTA_EXCEEDED");
      if (makeDefault) await tx.query("UPDATE catalog.tenant_definitions SET is_default=false WHERE tenant_id=$1 AND is_default", [tenantId]);
      await tx.query("INSERT INTO catalog.tenant_definitions(tenant_id,definition_id,definition_version,is_default) " +
        "VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,definition_id,definition_version) " +
        "DO UPDATE SET is_default=catalog.tenant_definitions.is_default OR EXCLUDED.is_default",
        [tenantId, definition.id, definition.version, makeDefault]);
  }
}
