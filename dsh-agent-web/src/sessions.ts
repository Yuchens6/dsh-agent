import { sessionReader } from "./session-reader.js";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { databaseCache, type SharedCache, type Sql, type Database } from "@dsh-agent/database";
export type { Sql, Database } from "@dsh-agent/database";

export interface Tokens { access: string; refresh: string; subject: string; accessUntil: number; refreshUntil: number }
export interface BrowserSession {
  csrf: string; expiresAt: number; seenAt: number;
  clientId?: string; tokens?: Tokens;
  exchangeId?: string;
  login?: { state: string; verifier: string; nonce: string; until: number };
  revocation?: { retryAt: number; attempts: number };
}
export interface SessionStore {
  read(id: string): Promise<BrowserSession | null>;
  create(id: string, session: BrowserSession): Promise<void>;
  locked<T>(id: string, work: (session: BrowserSession | null, save: (session: BrowserSession | null, newId?: string) => Promise<void>) => Promise<T>): Promise<T>;
  pending(now: number): Promise<string[]>;
  sweep(now: number): Promise<void>;
  ready(): Promise<void>;
}
export const opaque = () => randomBytes(32).toString("base64url");
export const sessionHash = (id: string) => createHash("sha256").update(id).digest("hex");

export function postgres(connectionString: string, max = 8, maxWaiting = 32) {
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 3000, statement_timeout: 15000 });
  let active = 0;
  async function admitted<T>(work: () => Promise<T>): Promise<T> {
    if (active >= max + maxWaiting) throw new Error("Session database busy");
    active++; try { return await work(); } finally { active--; }
  }
  const db: Database = {
    query: (sql, values) => admitted(() => pool.query(sql, values)),
    transaction: work => admitted(async () => {
      const client = await pool.connect();
      try { await client.query("BEGIN"); await client.query("SET LOCAL lock_timeout='5s'");
        const result = await work(client); await client.query("COMMIT"); return result;
      } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    }),
  };
  const cached = databaseCache(db, "web", connectionString);
  return { db: cached, close: async () => { cached.closeCache(); await pool.end(); } };
}

export function sessionStore(db: Database, encryptionKey: string, shared?: SharedCache): SessionStore {
  if (!/^[a-f0-9]{64}$/i.test(encryptionKey)) throw new Error("WEB_SESSION_ENCRYPTION_KEY must be a 32-byte hex key");
  const key = Buffer.from(encryptionKey, "hex");
  function seal(id: string, value: BrowserSession) {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(id));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
  }
  function open(id: string, text: string): BrowserSession {
    const bytes = Buffer.from(text, "base64"), decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(id)); decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
  }
  async function insert(tx: Sql, id: string, session: BrowserSession) {
    await tx.query("INSERT INTO web.browser_sessions(id_hash, encrypted_payload, expires_at, retry_at) VALUES ($1,$2,$3,$4)",
      [id, seal(id, session), session.expiresAt, session.revocation?.retryAt ?? null]);
  }
  return {
    read: sessionReader(db, open, shared),
    create: (id, session) => insert(db, id, session),
    locked: (id, work) => db.transaction(async tx => {
      const row = (await tx.query<{ encrypted_payload: string }>("SELECT encrypted_payload FROM web.browser_sessions WHERE id_hash=$1 FOR UPDATE", [id])).rows[0];
      return work(row ? open(id, row.encrypted_payload) : null, async (session, newId) => {
        if (!session || newId) await tx.query("DELETE FROM web.browser_sessions WHERE id_hash=$1", [id]);
        if (session && newId) await insert(tx, newId, session);
        else if (session) await tx.query("UPDATE web.browser_sessions SET encrypted_payload=$2, expires_at=$3, retry_at=$4 WHERE id_hash=$1",
          [id, seal(id, session), session.expiresAt, session.revocation?.retryAt ?? null]);
      });
    }),
    pending: async now => (await db.query<{ id_hash: string }>("SELECT id_hash FROM web.browser_sessions WHERE retry_at <= $1 AND expires_at > $1 ORDER BY retry_at LIMIT 16", [now])).rows.map(row => row.id_hash),
    sweep: async now => { await db.query("DELETE FROM web.browser_sessions WHERE id_hash IN (SELECT id_hash FROM web.browser_sessions WHERE expires_at <= $1 LIMIT 500)", [now]); },
    ready: async () => { await db.query("SELECT 1 FROM web.browser_sessions LIMIT 1"); },
  };
}
