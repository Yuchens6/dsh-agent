import type { Sql } from "./index.js";

// Reviewed query boundaries, never inferred from arbitrary SQL or caller input.
export const scopeColumns: Readonly<Record<string, readonly string[]>> = {
  "run_control.object_projects": ["tenant_id","owner_uid","workspace_id","space"],
  "workspace.files": ["workspace_id"],
  "quota.model_calls": ["tenant_id", "owner_uid"],
  "knowledge.corpora": ["id"],
  "knowledge.documents": ["corpus_id"],
  "knowledge.records": ["corpus_id"],
  "knowledge.entities": ["corpus_id"],
  "knowledge.relationships": ["corpus_id"],
};

export function validateScope(tables: readonly string[], scope: readonly string[]) {
  if (!scope.length || scope.some(value => typeof value !== "string" || value.length > 1024) ||
      tables.some(table => scopeColumns[table]?.length !== scope.length)) throw new Error("Invalid cache scope");
}

export function normalizeScope(tables: readonly string[], scope: readonly string[]) {
  validateScope(tables, scope);
  // PostgreSQL UUID equality ignores input case; the revision key must do so too.
  return tables.every(table => table === "workspace.files") ? scope.map(value => value.toLowerCase()) : [...scope];
}

export async function installScopedTable(tx: Sql, schema: string, table: string) {
  const columns = scopeColumns[`${schema}.${table}`]!;
  // One upsert per distinct affected scope per statement, including BOTH sides of a move.
  // Scope revisions are tombstones: deleting/recreating an owner must not resurrect old cache keys.
  const projection = `jsonb_build_array(${columns.map(column => `${column}::text`).join(",")})`;
  for (const event of ["insert", "update", "delete"] as const) {
    const relations = event === "insert" ? ["new_rows"] : event === "delete" ? ["old_rows"] : ["old_rows", "new_rows"];
    const selects = relations.map(relation => `SELECT ${projection} AS scope_key FROM ${relation}`).join(" UNION ");
    const name = `bump_scope_${table}_${event}`;
    await tx.query(`CREATE OR REPLACE FUNCTION ${schema}.${name}() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
      BEGIN
        INSERT INTO ${schema}.cache_scope_revisions(table_name,scope_key,revision)
        SELECT '${table}',scope_key,gen_random_uuid() FROM (${selects}) affected
        GROUP BY scope_key ORDER BY scope_key
        ON CONFLICT(table_name,scope_key) DO UPDATE SET revision=EXCLUDED.revision;
        RETURN NULL;
      END $$`);
    await tx.query(`REVOKE ALL ON FUNCTION ${schema}.${name}() FROM PUBLIC`);
    const referencing = relations.map(relation => `${relation === "old_rows" ? "OLD" : "NEW"} TABLE AS ${relation}`).join(" ");
    await tx.query(`CREATE OR REPLACE TRIGGER dsh_cache_scope_${event} AFTER ${event.toUpperCase()} ON ${schema}.${table}
      REFERENCING ${referencing} FOR EACH STATEMENT EXECUTE FUNCTION ${schema}.${name}()`);
    await tx.query(`ALTER TABLE ${schema}.${table} ENABLE ALWAYS TRIGGER dsh_cache_scope_${event}`);
  }
  // Table epoch changes only for TRUNCATE/migration, not every user's write.
  await tx.query(`CREATE OR REPLACE TRIGGER dsh_cache_scope_truncate AFTER TRUNCATE ON ${schema}.${table}
    FOR EACH STATEMENT EXECUTE FUNCTION ${schema}.bump_cache_revision()`);
  await tx.query(`ALTER TABLE ${schema}.${table} ENABLE ALWAYS TRIGGER dsh_cache_scope_truncate`);
  // Old binaries check this trigger's existence and safely fall back to SQL.
  await tx.query(`DROP TRIGGER IF EXISTS dsh_cache_revision ON ${schema}.${table}`);
}

export function scopeRevisionSql(schema: string) {
  return `SELECT r.table_name,r.revision::text || ':' || COALESCE(s.revision::text,'empty') AS revision
    FROM ${schema}.cache_revisions r
    JOIN pg_catalog.pg_namespace n ON n.nspname=$2
    JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname=r.table_name AND c.relkind='r'
    LEFT JOIN ${schema}.cache_scope_revisions s ON s.table_name=r.table_name AND s.scope_key=$3::jsonb
    WHERE r.table_name=ANY($1::text[]) AND NOT c.relrowsecurity AND pg_catalog.has_table_privilege(c.oid,'SELECT')
    AND (SELECT count(*) FROM pg_catalog.pg_trigger t WHERE t.tgrelid=c.oid AND t.tgenabled='A'
      AND t.tgname IN ('dsh_cache_scope_insert','dsh_cache_scope_update','dsh_cache_scope_delete','dsh_cache_scope_truncate'))=4
    ORDER BY r.table_name`;
}
