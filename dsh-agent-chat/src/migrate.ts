import { readFile } from "node:fs/promises";
import { installCache } from "@dsh-agent/database";
import { postgres } from "./database.js";
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const { db, close } = postgres(url);
try {
  await db.transaction(async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(78411201)");
    await tx.query("CREATE TABLE IF NOT EXISTS chat.schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const [version, file] of [[1, "001_initial.sql"], [2, "002_execution.sql"], [3, "003_lifecycle.sql"], [4, "004_audit.sql"], [5, "005_admission.sql"], [6, "006_projects.sql"],[7,"007_attachments.sql"],[8,"008_document_attachments.sql"],[9,"009_attachment_retention.sql"],[10,"010_message_version.sql"],[11,"011_outbox_age.sql"],[12,"012_outbox_claim.sql"],[13,"013_task_binding.sql"]] as const) {
      const existing = await tx.query("SELECT version FROM chat.schema_migrations WHERE version=$1", [version]);
      if (!existing.rows.length) await tx.query(await readFile(new URL("../migrations/" + file, import.meta.url), "utf8"));
    }
    await installCache(tx, "chat");
  });
} finally { await close(); }
