import { readFile } from "node:fs/promises";
import { installCache } from "@dsh-agent/database";
import { postgres } from "./database.js";
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const { db, close } = postgres(process.env.DATABASE_URL);
try {
  await db.transaction(async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(78411202)");
    await tx.query("CREATE TABLE IF NOT EXISTS workspace.schema_migrations(version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const [version,file] of [[1,"001_initial.sql"],[2,"002_audit.sql"],[3,"003_project_workspaces.sql"],[4,"004_artifacts.sql"],[5,"005_file_changes.sql"],[6,"006_session_files.sql"],[7,"007_file_summaries.sql"],[8,"008_generated_images.sql"],[9,"009_html_courseware.sql"],[10,"010_unbounded_text_files.sql"]] as const) {
      const result = await tx.query("SELECT version FROM workspace.schema_migrations WHERE version=$1", [version]);
      if (!result.rows.length) await tx.query(await readFile(new URL("../migrations/"+file, import.meta.url), "utf8"));
    }
    await installCache(tx, "workspace");
  });
} finally { await close(); }
