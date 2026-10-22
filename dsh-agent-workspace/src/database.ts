import pg from "pg";
import { databaseCache, type Database } from "@dsh-agent/database";
export type { Sql, Database } from "@dsh-agent/database";
export function postgres(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 3000, statement_timeout: 8000 });
  const db: Database = {
    query: (sql, values) => pool.query(sql, values),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const value = await work(client);
        await client.query("COMMIT");
        return value;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    },
  };
  const cached = databaseCache(db, "workspace", connectionString);
  return { db: cached, close: async () => { cached.closeCache(); await pool.end(); } };
}
