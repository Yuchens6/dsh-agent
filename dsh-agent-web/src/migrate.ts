import { readFile } from "node:fs/promises";
import { postgres } from "./sessions.js";
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const { db, close } = postgres(process.env.DATABASE_URL);
try {
  await db.transaction(async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(78411211)");
    await tx.query(await readFile(new URL("../migrations/001_sessions.sql", import.meta.url), "utf8"));
  });
} finally { await close(); }
