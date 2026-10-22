// Pause API admission before --apply. Additive metadata migration, no model or user-task replay.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { root, state, serviceEnvironment } from "./platform.mjs";
const mode = process.argv[2]; assert.ok(process.argv.length === 3 && ["--plan", "--apply"].includes(mode), "Usage: project-upgrade.mjs --plan | --apply");
const clients = await Promise.all(["chat", "workspace", "run-control"].map(async name => new pg.Pool({ connectionString: (await serviceEnvironment(name)).DATABASE_URL, max: 1 })));
const [chat, workspace, runs] = clients;
const fingerprint = rows => createHash("sha256").update(JSON.stringify(rows)).digest("hex");
async function snapshot() {
  const conversations = (await chat.query("SELECT id,tenant_id,owner_uid,workspace_id FROM chat.conversations ORDER BY id")).rows;
  const workspaces = (await workspace.query("SELECT id,tenant_id,owner_uid,used_bytes,file_count FROM workspace.workspaces ORDER BY id")).rows;
  const files = (await workspace.query("SELECT workspace_id,path,blob_id,size_bytes FROM workspace.files ORDER BY workspace_id,path")).rows;
  return { conversations: conversations.length, workspaces: workspaces.length, files: files.length, digest: fingerprint([conversations, workspaces, files]) };
}
const report = { checkedAt: new Date().toISOString(), mode, complete: false };
try {
  const versions = { chat: Number((await chat.query("SELECT max(version) AS version FROM chat.schema_migrations")).rows[0].version), workspace: Number((await workspace.query("SELECT max(version) AS version FROM workspace.schema_migrations")).rows[0].version) };
  assert.ok(versions.chat >= 5 && versions.workspace >= 2, "Earlier native migrations are required");
  report.before = await snapshot(); report.versionsBefore = versions;
  report.activeOrQueued = Number((await runs.query("SELECT count(*) AS count FROM run_control.runs WHERE state IN ('queued','running')")).rows[0].count);
  report.pendingRunCommands = Number((await chat.query("SELECT count(*) AS count FROM chat.conversation_outbox WHERE subject='agent.commands.run.requested.v1' AND published_at IS NULL")).rows[0].count);
  if (mode === "--apply") {
    assert.equal(report.activeOrQueued + report.pendingRunCommands, 0, "Wait for accepted tasks to finish before deployment");
    for (const [client, schema, target, file, lock] of [[workspace, "workspace", 3, "003_project_workspaces.sql", 78411202], [chat, "chat", 6, "006_projects.sql", 78411201]]) {
      await client.query("BEGIN");
      try {
        await client.query("SELECT pg_advisory_xact_lock($1)", [lock]);
        if (!(await client.query(`SELECT version FROM ${schema}.schema_migrations WHERE version=$1`, [target])).rows.length) {
          await client.query(await readFile(resolve(root, `dsh-agent-${schema}/migrations/${file}`), "utf8"));
        }
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
    }
    report.after = await snapshot(); assert.deepEqual(report.after, report.before, "Existing session/workspace/file bindings changed unexpectedly");
  }
  report.complete = true;
} catch { report.error = "PROJECT_UPGRADE_FAILED_INSPECT_VERSIONS_AND_RETRY_AFTER_PREFLIGHT"; process.exitCode = 1; }
finally {
  await Promise.all(clients.map(client => client.end()));
  await mkdir(resolve(state, "test-reports"), { recursive: true });
  await writeFile(resolve(state, mode === "--apply" ? "test-reports/project-upgrade-latest.json" : "test-reports/project-upgrade-plan.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(report));
}
