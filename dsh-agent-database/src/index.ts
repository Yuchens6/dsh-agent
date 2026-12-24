export {ProjectLedger} from "./project-ledger.js";
export { maintainEvents } from "./retention.js";
export { previewCache, checkRedisUrl } from "./preview-cache.js";
import { createHash, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { serialize, deserialize } from "node:v8";
import { redisCache, type SharedCache } from "./redis.js";
import { observeDatabase } from "@dsh-agent/observability";
import { cacheKey } from "./cache-key.js";
import { installScopedTable, normalizeScope, scopeColumns, scopeRevisionSql, validateScope } from "./scopes.js";
export { redisCommands, redisCache, redisRateLimitCounter, type SharedCache, type RateLimitCounter } from "./redis.js";

export interface Sql {
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>;
}
export interface Database extends Sql {
  transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T>;
  cached?<T>(tables: readonly string[], key: unknown, load: () => Promise<T>, scope?: readonly string[]): Promise<T>;
  cacheStats?(): CacheStats;
  closeCache?(): void;
}
export interface CacheOptions { enabled: boolean; ttlMs: number; maxEntries: number; maxBytes: number; maxEntryBytes: number; localEnabled?: boolean; localTtlMs?: number }
export interface CacheStats { hits: number; misses: number; bypasses: number; invalidations: number; errors: number; evictions: number; entries: number; bytes: number; l1_hits: number; l2_hits: number; l2_misses: number; l2_errors: number; l2_writes: number }
export interface CacheTier { store: SharedCache; namespace: string; encryptionKey: string; localTables: readonly string[] }
const defaults: CacheOptions = { enabled: true, ttlMs: 30_000, maxEntries: 1000, maxBytes: 16 * 1024 * 1024, maxEntryBytes: 256 * 1024 };
export function cacheOptions(env: NodeJS.ProcessEnv = process.env): CacheOptions {
  if (env.DB_CACHE_ENABLED !== undefined && !["true", "false"].includes(env.DB_CACHE_ENABLED)) throw new Error("Invalid DB_CACHE_ENABLED");
  if (env.DB_CACHE_L1_ENABLED !== undefined && !["true", "false"].includes(env.DB_CACHE_L1_ENABLED)) throw new Error("Invalid DB_CACHE_L1_ENABLED");
  const integer = (name: string, fallback: number, max: number) => {
    const value = env[name] === undefined ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${name}`);
    return value;
  };
  const value = { enabled: env.DB_CACHE_ENABLED !== "false", localEnabled: env.DB_CACHE_L1_ENABLED !== "false",
    localTtlMs: integer("DB_CACHE_L1_TTL_MS", 2000, 300_000), ttlMs: integer("DB_CACHE_TTL_MS", defaults.ttlMs, 300_000),
    maxEntries: integer("DB_CACHE_MAX_ENTRIES", defaults.maxEntries, 100_000),
    maxBytes: integer("DB_CACHE_MAX_BYTES", defaults.maxBytes, 256 * 1024 * 1024),
    maxEntryBytes: integer("DB_CACHE_MAX_ENTRY_BYTES", defaults.maxEntryBytes, 4 * 1024 * 1024) };
  if (value.maxEntryBytes > value.maxBytes) throw new Error("Cache entry limit exceeds total limit");
  return value;
}
// SQL annotations are an explicit, reviewed opt-in. Transactions receive the raw Sql client.
// Never infer cacheability from SELECT alone: SELECT can lock, depend on time, or have side effects.
export function cacheSql(tables: readonly string[], sql: string) {
  if (!tables.length || tables.some(table => !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(table))) throw new Error("Invalid cache dependencies");
  if (!/^SELECT\s/i.test(sql) || /;|\bFOR\s+(?:UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)\b|\b(?:now|clock_timestamp|statement_timestamp|transaction_timestamp|random|nextval|setval|set_config|pg_advisory\w*)\s*\(|\bCURRENT_(?:TIMESTAMP|DATE|TIME|USER)\b/i.test(sql)) throw new Error("Unsafe cached SQL");
  return `/* dsh-cache:${[...new Set(tables)].sort().join(",")} */ ${sql}`;
}
export function scopedCacheSql(tables: readonly string[], sql: string, parameters: readonly number[]) {
  const annotated = cacheSql(tables, sql);
  if (!parameters.length || parameters.some(index => !Number.isSafeInteger(index) || index < 1 || index > 100) ||
      tables.some(table => scopeColumns[table]?.length !== parameters.length)) throw new Error("Invalid cache scope parameters");
  return annotated.replace(" */", `;scope:${parameters.join(",")} */`);
}
export function cachedRead<T>(db: Database, tables: readonly string[], key: unknown, load: () => Promise<T>, scope?: readonly string[]): Promise<T> {
  return db.cached ? db.cached(tables, key, load, scope) : load();
}

// A version fence is checked on EVERY access, including hits. PostgreSQL is the authority;
// an unavailable/missing fence can only bypass cache, never authorize a stale response.
export function withDatabaseCache(raw: Database, schema: string, options: CacheOptions = cacheOptions(), tier?: CacheTier): Database & { cacheStats(): CacheStats; closeCache(): void } {
  const db = observeDatabase(raw, schema);
  if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error("Invalid cache schema");
  if (tier && (!/^[a-f0-9]{64}$/i.test(tier.encryptionKey) || !/^[a-zA-Z0-9:_-]{1,160}$/.test(tier.namespace))) throw new Error("Invalid shared cache configuration");
  const encryptionKey = tier ? Buffer.from(tier.encryptionKey, "hex") : undefined;
  let closed = false;
  const entries = new Map<string, { revision: string; bytes: Buffer; until: number }>();
  const stats: CacheStats = { hits: 0, misses: 0, bypasses: 0, invalidations: 0, errors: 0, evictions: 0, entries: 0, bytes: 0, l1_hits: 0, l2_hits: 0, l2_misses: 0, l2_errors: 0, l2_writes: 0 };
  const remove = (key: string) => { const entry = entries.get(key); if (entry) { stats.bytes -= entry.bytes.length; entries.delete(key); } };
  function remember(id: string, revision: string, bytes: Buffer, ttlMs: number) {
    if (closed || ttlMs <= 0) return;
    remove(id);
    const now = Date.now();
    for (const [key, entry] of entries) if (entry.until <= now) remove(key);
    while (entries.size >= options.maxEntries || stats.bytes + bytes.length > options.maxBytes) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      remove(oldest); stats.evictions++;
    }
    entries.set(id, { revision, bytes, until: now + ttlMs }); stats.bytes += bytes.length;
  }
  const dependencies = (tables: readonly string[]) => {
    const unique = [...new Set(tables)].sort();
    if (!unique.length || unique.length > 32 || unique.some(table => !new RegExp(`^${schema}\\.[a-z][a-z0-9_]*$`).test(table))) throw new Error("Invalid cache dependencies");
    return unique.map(table => table.slice(schema.length + 1));
  };
  async function revision(tables: string[], scope?: readonly string[]) {
    try {
      // Never remove the generic cache's RLS exclusion. Only the teaching projection
      // has an explicit, transaction-scoped owner check and a dedicated project token.
      if(schema==="run_control" && tables.length===1 && tables[0]==="object_projects" && scope?.[3]==="teaching"){
        const args=[...scope];
        return await db.transaction(async tx=>{
          await tx.query("SELECT set_config('objects.tenant',$1,true),set_config('objects.uid',$2,true),"+
            "set_config('objects.workspace',$3,true),set_config('objects.space',$4,true)",args);
          const head=(await tx.query<{token:string}>("SELECT cache_token::text AS token FROM run_control.object_projects "+
            "WHERE tenant_id=$1 AND owner_uid=$2 AND workspace_id=$3 AND space=$4 AND revision>0 "+
            "AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='run_control.object_projects'::regclass "+
            "AND tgname='project_cache_token' AND tgenabled='A')",args)).rows[0];
          return head?.token??null;
        });
      }
      // Checking trigger presence/enabled state also makes a missing migration fail open to SQL.
      // Tokens are random UUIDs, preventing an ABA when a migration reinstalls the fence.
      const { rows } = await db.query(scope ? scopeRevisionSql(schema) : `SELECT r.table_name,r.revision::text FROM ${schema}.cache_revisions r
        JOIN pg_catalog.pg_namespace n ON n.nspname=$2
        JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname=r.table_name AND c.relkind='r'
        JOIN pg_catalog.pg_trigger t ON t.tgrelid=c.oid AND t.tgname='dsh_cache_revision' AND t.tgenabled='A'
        WHERE r.table_name=ANY($1::text[]) AND NOT c.relrowsecurity AND pg_catalog.has_table_privilege(c.oid,'SELECT')
        ORDER BY r.table_name`, scope ? [tables, schema, JSON.stringify(scope)] : [tables, schema]);
      if (rows.length !== tables.length || rows.some((row, i) => row.table_name !== tables[i] || typeof row.revision !== "string")) return null;
      return rows.map(row => row.revision).join(":");
    } catch { stats.errors++; return null; }
  }
  async function cached<T>(tables: readonly string[], key: unknown, load: () => Promise<T>, scope?: readonly string[]): Promise<T> {
    if (!options.enabled || closed) { stats.bypasses++; return load(); }
    const names = dependencies(tables);
    if (scope) scope = normalizeScope(tables, scope);
    const useLocal = options.localEnabled !== false && (!tier || tables.every(table => tier.localTables.includes(table)));
    const localTtl = tier ? Math.min(options.ttlMs, options.localTtlMs ?? 2000) : options.ttlMs;
    let id: string;
    try { id = createHash("sha256").update(cacheKey([names, scope, key])).digest("hex"); }
    catch { stats.bypasses++; return load(); }
    const before = await revision(names, scope);
    if (before === null) { remove(id); stats.bypasses++; return load(); }
    const existing = entries.get(id);
    if (existing && existing.until > Date.now() && existing.revision === before) {
      entries.delete(id); entries.set(id, existing); stats.hits++; stats.l1_hits++;
      return deserialize(existing.bytes) as T;
    }
    if (existing) { if (existing.revision !== before) stats.invalidations++; remove(id); }
    // A delayed writer can only fill an OLD versioned key, never replace a new revision.
    // Node major separates V8 serialization compatibility domains during rolling upgrades.
    const sharedKey = tier ? `${tier.namespace}:v2:n${process.versions.node.split(".")[0]}:${schema}:${id}:${createHash("sha256").update(before).digest("hex")}` : "";
    if (tier) {
      try {
        const started = Date.now(), hit = await tier.store.get(sharedKey, options.maxEntryBytes + 28);
        if (hit && hit.bytes.length >= 28 && hit.bytes.length <= options.maxEntryBytes + 28) {
          const decipher = createDecipheriv("aes-256-gcm", encryptionKey!, hit.bytes.subarray(0,12));
          decipher.setAAD(Buffer.from(sharedKey)); decipher.setAuthTag(hit.bytes.subarray(12,28));
          const bytes = Buffer.concat([decipher.update(hit.bytes.subarray(28)), decipher.final()]);
          const value = deserialize(bytes) as T;
          if (useLocal) remember(id, before, bytes, Math.min(localTtl, hit.ttlMs - (Date.now() - started)));
          stats.hits++; stats.l2_hits++; return value;
        }
        stats.l2_misses++;
      } catch { stats.l2_errors++; stats.errors++; }
    }
    stats.misses++;
    // Loaders remain request-local, so cancellation/error state is not shared across callers.
    // A future coalescer must key by both query AND validated revision and isolate cancellation.
    const value = await load();
    const after = await revision(names, scope);
    if (after === null || before !== after) { stats.invalidations++; return value; }
    let bytes: Buffer;
    try { bytes = serialize(value); } catch { stats.errors++; return value; }
    if (bytes.length > options.maxEntryBytes) { stats.bypasses++; return value; }
    if (tier && !closed) {
      try {
        const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", encryptionKey!, iv);
        cipher.setAAD(Buffer.from(sharedKey));
        const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
        await tier.store.set(sharedKey, Buffer.concat([iv, cipher.getAuthTag(), body]), options.ttlMs);
        stats.l2_writes++;
      } catch { stats.l2_errors++; stats.errors++; }
    }
    // Expiry bounds residence. PostgreSQL revisions, not TTL or notifications, provide consistency.
    if (useLocal) remember(id, before, bytes, localTtl);
    return value;
  }
  return {
    transaction: work => db.transaction(work), cached,
    query: <T extends Record<string, unknown>>(sql: string, values?: unknown[]) => {
      const mark = /^\/\* dsh-cache:([a-z0-9_.,]+)(?:;scope:([0-9,]+))? \*\/ (SELECT[\s\S]*)$/.exec(sql);
      if (!mark) { stats.bypasses++; return db.query<T>(sql, values); }
      const tables = mark[1]!.split(","), query = mark[3]!; cacheSql(tables, query);
      const scope = mark[2]?.split(",").map(index => values?.[Number(index) - 1]) as string[] | undefined;
      if (scope) validateScope(tables, scope);
      return cached(tables, [query, values ?? []], async () => ({ rows: (await db.query<T>(query, values)).rows }), scope);
    },
    cacheStats: () => ({ ...stats, entries: entries.size }),
    closeCache: () => { closed = true; entries.clear(); stats.bytes = 0; tier?.store.close(); },
  };
}

export const cacheTables = {
  chat: ["conversations", "conversation_messages", "projects"],
  workspace: ["files"],
  catalog: ["definitions", "tenant_definitions", "studio_agents", "skills", "skill_versions"],
  run_control: ["runs"],
  quota: ["model_calls", "points_ledger"],
  audit: ["records"],
  knowledge: ["corpora", "documents", "records", "entities", "relationships"],
  web: [],
} as const;
export function cacheMetrics(db: Database): Record<string, number> {
  return Object.fromEntries(Object.entries(db.cacheStats?.() ?? {}).map(([key,value]) =>
    ["cache_" + key + (["entries","bytes"].includes(key) ? "" : "_total"), value]));
}
export type CacheSchema = keyof typeof cacheTables;

// Only relatively stable/high-reuse reads occupy process memory. Usage aggregates use
// Redis only; cheap/high-churn lists and security/financial decisions remain SQL.
export const localCacheTables: readonly string[] = [
  "run_control.object_projects", "chat.projects", "workspace.files", ...cacheTables.catalog.map(table => `catalog.${table}`),
  ...cacheTables.knowledge.map(table => `knowledge.${table}`),
];
export function databaseCache(db: Database, schema: CacheSchema, connectionString: string, env: NodeJS.ProcessEnv = process.env) {
  const options = cacheOptions(env), redisUrl = env.DB_CACHE_REDIS_URL;
  if (!options.enabled || !redisUrl || !cacheTables[schema].length) return withDatabaseCache(db, schema, options);
  let url: URL, databaseUrl: URL;
  try { url = new URL(redisUrl); databaseUrl = new URL(connectionString); }
  catch { throw new Error("Invalid cache/database URL"); }
  if (!["redis:", "rediss:"].includes(url.protocol)) throw new Error("Invalid Redis protocol");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (env.NODE_ENV === "production" && (!url.password || !loopback && url.protocol !== "rediss:")) throw new Error("Production Redis requires authentication and remote TLS");
  const encryptionKey = env.DB_CACHE_ENCRYPTION_KEY ?? "", namespace = env.DB_CACHE_NAMESPACE ?? "dsh";
  if (!/^[a-f0-9]{64}$/i.test(encryptionKey)) throw new Error("DB_CACHE_ENCRYPTION_KEY must be a 32-byte hex key");
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(namespace)) throw new Error("Invalid DB_CACHE_NAMESPACE");
  const timeoutMs = Number(env.DB_CACHE_REDIS_TIMEOUT_MS ?? 200);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 2000) throw new Error("Invalid DB_CACHE_REDIS_TIMEOUT_MS");
  // Password rotation does not change identity; database, role and connection options do.
  databaseUrl.password = "";
  const identity = createHash("sha256").update(databaseUrl.href).digest("hex");
  return withDatabaseCache(db, schema, options, { store: redisCache(redisUrl, { timeoutMs }),
    namespace: `${namespace}:${identity}`, encryptionKey, localTables: localCacheTables });
}

// Run as schema owner, inside the existing migration transaction/advisory lock.
// No runtime DDL, and no application writes or messages are needed to invalidate other replicas.
export async function installCache(tx: Sql, schema: CacheSchema, options: { legacyTableFences?: boolean } = {}) {
  if (!Object.hasOwn(cacheTables, schema)) throw new Error("Invalid cache schema");
  const tables: readonly string[] = cacheTables[schema];
  if (!tables.length) return;
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["dsh-cache-migration:" + schema]);
  await tx.query(`CREATE TABLE IF NOT EXISTS ${schema}.cache_revisions(table_name text PRIMARY KEY,revision uuid NOT NULL DEFAULT gen_random_uuid())`);
  await tx.query(`REVOKE ALL ON ${schema}.cache_revisions FROM PUBLIC`);
  await tx.query(`CREATE TABLE IF NOT EXISTS ${schema}.cache_scope_revisions(
    table_name text NOT NULL,scope_key jsonb NOT NULL,revision uuid NOT NULL,
    PRIMARY KEY(table_name,scope_key))`);
  await tx.query(`REVOKE ALL ON ${schema}.cache_scope_revisions FROM PUBLIC`);
  await tx.query(`CREATE OR REPLACE FUNCTION ${schema}.bump_cache_revision() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
    BEGIN
      UPDATE ${schema}.cache_revisions SET revision=gen_random_uuid() WHERE table_name=TG_TABLE_NAME;
      IF NOT FOUND THEN RAISE EXCEPTION 'Missing cache revision'; END IF;
      RETURN NULL;
    END $$`);
  await tx.query(`REVOKE ALL ON FUNCTION ${schema}.bump_cache_revision() FROM PUBLIC`);
  for (const table of tables) {
    // Locks exclude writes until the revision + trigger are committed together. Reinstallation
    // rotates the token, including when a trigger was disabled during offline maintenance.
    await tx.query(`LOCK TABLE ${schema}.${table} IN SHARE ROW EXCLUSIVE MODE`);
    await tx.query(`INSERT INTO ${schema}.cache_revisions(table_name) VALUES($1) ON CONFLICT(table_name) DO UPDATE SET revision=gen_random_uuid()`, [table]);
    if (!options.legacyTableFences && scopeColumns[`${schema}.${table}`]) {
      await installScopedTable(tx, schema, table);
      continue;
    }
    if (!options.legacyTableFences && uncachedTables.includes(`${schema}.${table}`)) {
      await tx.query(`DROP TRIGGER IF EXISTS dsh_cache_revision ON ${schema}.${table}`);
      continue;
    }
    await tx.query(`CREATE OR REPLACE TRIGGER dsh_cache_revision AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${schema}.${table}
      FOR EACH STATEMENT EXECUTE FUNCTION ${schema}.bump_cache_revision()`);
    await tx.query(`ALTER TABLE ${schema}.${table} ENABLE ALWAYS TRIGGER dsh_cache_revision`);
  }
  const reader = ({ catalog: "catalog_reader", audit: "audit_writer", knowledge: "knowledge_reader" } as Partial<Record<CacheSchema,string>>)[schema];
  if (reader && (await tx.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=$1", [reader])).rows.length) {
    await tx.query(`REVOKE ALL ON ${schema}.cache_revisions FROM "${reader}"`);
    await tx.query(`GRANT SELECT ON ${schema}.cache_revisions TO "${reader}"`);
    await tx.query(`REVOKE ALL ON ${schema}.cache_scope_revisions FROM "${reader}"`);
    await tx.query(`GRANT SELECT ON ${schema}.cache_scope_revisions TO "${reader}"`);
  }
}

// Keep migration metadata for old deployments; remove their now-unused global write locks.
const uncachedTables: readonly string[] = ["chat.conversations", "chat.conversation_messages", "run_control.runs", "quota.points_ledger", "audit.records"];
