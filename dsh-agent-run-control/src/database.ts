import pg from "pg";
import { databaseCache, cacheMetrics, type Database } from "@dsh-agent/database";
import { z } from "zod";
import { boundedDatabase } from "./capacity.js";

export type { Sql, Database } from "@dsh-agent/database";

function createPoolDatabase(connectionString: string, max: number, waiting: number) {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 3000,
    statement_timeout: 8000,
  });
  const raw: Database = {
    query: (sql, values) => pool.query(sql, values),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const value = await work(client);
        await client.query("COMMIT");
        return value;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
  const bounded = boundedDatabase(raw, max + waiting);
  return { pool, bounded };
}

export function postgres(connectionString: string) {
  const fgMax = z.coerce.number().int().min(1).max(100).default(10).parse(process.env.DB_POOL_MAX);
  const fgWaiting = z.coerce.number().int().min(0).max(1000).default(64).parse(process.env.DB_MAX_WAITING);
  const bgMax = z.coerce.number().int().min(1).max(100).default(4).parse(process.env.DB_BG_POOL_MAX);
  const bgWaiting = z.coerce.number().int().min(0).max(1000).default(32).parse(process.env.DB_BG_MAX_WAITING);

  // Foreground pool serves API requests, worker heartbeats, and online lease authorization.
  const fg = createPoolDatabase(connectionString, fgMax, fgWaiting);
  const cachedFg = databaseCache(fg.bounded.db, "run_control", connectionString);

  // Dedicated background pool prevents outbox/projection bursts from starving foreground leases.
  const bg = createPoolDatabase(connectionString, bgMax, bgWaiting);

  return {
    db: cachedFg,
    backgroundDb: bg.bounded.db,
    snapshot: () => {
      const bgSnap = bg.bounded.snapshot();
      return {
        ...fg.bounded.snapshot(),
        db_bg_operations: bgSnap.db_operations,
        db_bg_capacity: bgSnap.db_capacity,
        db_bg_rejected_total: bgSnap.db_rejected_total,
        ...cacheMetrics(cachedFg),
      };
    },
    close: async () => {
      cachedFg.closeCache();
      await Promise.all([fg.pool.end(), bg.pool.end()]);
    },
  };
}
