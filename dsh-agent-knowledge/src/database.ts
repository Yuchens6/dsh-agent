import pg from "pg";
import { databaseCache, type Database } from "@dsh-agent/database";
export type { Sql, Database } from "@dsh-agent/database";
import { KnowledgeError } from "./network.js";
export function postgres(connectionString: string, options: { readOnly?: boolean; max?: number; maxWaiting?: number } = {}) {
  const max = options.max ?? 8, capacity = max + (options.maxWaiting ?? 16);
  if (!Number.isInteger(max) || max < 1 || max > 64 || !Number.isInteger(capacity) || capacity < max || capacity > 256) throw new Error("Invalid database capacity");
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 3000, statement_timeout: 5000,
    options: options.readOnly === false ? undefined : "-c default_transaction_read_only=on" });
  let active = 0;
  async function admit<T>(work: () => Promise<T>) {
    if (active >= capacity) throw new KnowledgeError(503, "DEPENDENCY_UNAVAILABLE");
    active++;
    try { return await work(); } finally { active--; }
  }
  const db: Database = {
    query: (sql, values) => admit(() => pool.query(sql, values)),
    transaction: work => admit(async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN"); const value = await work(client); await client.query("COMMIT"); return value;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    }),
  };
  const cached = databaseCache(db, "knowledge", connectionString);
  return { ...cached, close: async () => { cached.closeCache(); await pool.end(); } };
}
