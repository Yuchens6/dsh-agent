import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import type { Database } from "../dsh-agent-workspace/src/database.js";
import type { BlobStore } from "../dsh-agent-workspace/src/storage.js";
export async function serviceDatabase(...schemas: Array<"chat" | "workspace" | "catalog" | "run_control" | "quota" | "audit">) {
  const pg = new PGlite();
  for (const schema of schemas) {
    await pg.exec("CREATE SCHEMA " + schema);
    await pg.exec(await readFile(new URL("../dsh-agent-" + schema.replaceAll("_", "-") + "/migrations/001_initial.sql", import.meta.url), "utf8"));
    if (schema === "catalog") await pg.exec(await readFile(new URL("../dsh-agent-catalog/migrations/002_studio.sql", import.meta.url), "utf8"));
    if (schema === "catalog") await pg.exec(await readFile(new URL("../dsh-agent-catalog/migrations/003_skills.sql", import.meta.url), "utf8"));
    if (schema === "catalog") await pg.exec(await readFile(new URL("../dsh-agent-catalog/migrations/004_skill_lifecycle.sql", import.meta.url), "utf8"));
    if (schema === "chat" || schema === "run_control") {
      await pg.exec(await readFile(new URL("../dsh-agent-" + schema.replaceAll("_", "-") + "/migrations/002_execution.sql", import.meta.url), "utf8"));
    }
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/003_support.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/004_usage.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/005_workflow.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/006_dispatch.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/007_progress.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/008_observability.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/009_skill_calls.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/011_session_affinity.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/012_scalable_scheduler.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/013_execution_pool.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/014_personal_memory.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/015_teaching.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/016_project_objects.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/017_object_spaces.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/018_teaching_resources.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/019_teaching_materials.sql", import.meta.url), "utf8"));
    if (schema === "run_control") await pg.exec(await readFile(new URL("../dsh-agent-run-control/migrations/020_teaching_reliability.sql", import.meta.url), "utf8"));
    if (schema === "quota") await pg.exec(await readFile(new URL("../dsh-agent-quota/migrations/002_usage.sql", import.meta.url), "utf8"));
    if (schema === "quota") await pg.exec(await readFile(new URL("../dsh-agent-quota/migrations/003_points.sql", import.meta.url), "utf8"));
    if (schema === "quota") await pg.exec(await readFile(new URL("../dsh-agent-quota/migrations/004_quota_counters.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/003_lifecycle.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/004_audit.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/005_admission.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/006_projects.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/007_attachments.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/008_document_attachments.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/009_attachment_retention.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/010_message_version.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/011_outbox_age.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/012_outbox_claim.sql", import.meta.url), "utf8"));
    if (schema === "chat") await pg.exec(await readFile(new URL("../dsh-agent-chat/migrations/013_task_binding.sql", import.meta.url), "utf8"));
    if (schema === "workspace") await pg.exec(await readFile(new URL("../dsh-agent-workspace/migrations/002_audit.sql", import.meta.url), "utf8"));
    if (schema === "workspace") await pg.exec(await readFile(new URL("../dsh-agent-workspace/migrations/003_project_workspaces.sql", import.meta.url), "utf8"));
    if (schema === "workspace") await pg.exec(await readFile(new URL("../dsh-agent-workspace/migrations/004_artifacts.sql", import.meta.url), "utf8"));
    if (schema === "workspace") await pg.exec(await readFile(new URL("../dsh-agent-workspace/migrations/005_file_changes.sql", import.meta.url), "utf8"));
    if (schema === "workspace") await pg.exec(await readFile(new URL("../dsh-agent-workspace/migrations/006_session_files.sql", import.meta.url), "utf8"));
    if (schema === "workspace") await pg.exec(await readFile(new URL("../dsh-agent-workspace/migrations/007_file_summaries.sql", import.meta.url), "utf8"));
    if (schema === "workspace") await pg.exec(await readFile(new URL("../dsh-agent-workspace/migrations/008_generated_images.sql", import.meta.url), "utf8"));
    if (schema === "workspace") await pg.exec(await readFile(new URL("../dsh-agent-workspace/migrations/009_html_courseware.sql", import.meta.url), "utf8"));
    if (schema === "workspace") await pg.exec(await readFile(new URL("../dsh-agent-workspace/migrations/010_unbounded_text_files.sql", import.meta.url), "utf8"));
    if (schema === "audit") await pg.exec(await readFile(new URL("../dsh-agent-audit/migrations/002_producers.sql", import.meta.url), "utf8"));
  }
  const db: Database = {
    query: (sql, values) => pg.query(sql, values),
    transaction: work => pg.transaction(tx => work({ query: (sql, values) => tx.query(sql, values) })),
  };
  return { pg, db };
}
export class MemoryBlobs implements BlobStore {
  objects = new Map<string, Uint8Array>();
  puts = 0;
  failPut = false;
  failDelete = false;
  async put(key: string, content: Uint8Array) {
    this.puts++;
    if (this.failPut) throw new Error("secret endpoint failure");
    if (this.objects.has(key)) throw new Error("immutable key exists");
    this.objects.set(key, content.slice());
  }
  async get(key: string, _expectedBytes: number) {
    const content = this.objects.get(key);
    if (!content) throw new Error("missing blob");
    return content.slice();
  }
  async delete(key: string) {
    if (this.failDelete) throw new Error("storage offline");
    this.objects.delete(key);
  }
  async ready() {}
}
export const definition = {
  id: "document-agent", version: 1, name: "文档助手", description: "安全文件操作",
  systemPrompt: "Only approved workspace tools.", model: { provider: "deepseek-official", name: "test-model" },
  tools: ["workspace.list", "workspace.read", "workspace.write"], skills: [],
  execution: { maxTurns: 5, maxOutputTokens: 1000, timeoutSeconds: 30 },
};
export const serviceSecrets = {
  apiWorkspace: "test-only-api-workspace-key-at-least-32",
  chatWorkspace: "test-only-chat-workspace-key-at-least-32",
  apiCatalog: "test-only-api-catalog-key-at-least-32",
  chatCatalog: "test-only-chat-catalog-key-at-least-32",
};
