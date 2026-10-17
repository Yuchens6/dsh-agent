// Explicit local model-profile upgrade. Old definitions and frozen runs are never rewritten.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";
import { root, state, serviceEnvironment } from "./platform.mjs";
import { discoverModelCatalog } from "../../dsh-agent-runtime-dsh/dist/model-catalog.js";
import { postgres } from "../../dsh-agent-catalog/dist/database.js";
import { CatalogRepository } from "../../dsh-agent-catalog/dist/repository.js";
import { AgentDefinition } from "../../dsh-agent-contracts/dist/index.js";
assert.ok(process.argv.length === 3 && ["--plan", "--apply"].includes(process.argv[2]), "Usage: model-profile.mjs --plan | --apply (pause API submissions before apply)");
const apply = process.argv[2] === "--apply";
const runtime = await serviceEnvironment("runtime-dsh"), catalogEnv = await serviceEnvironment("catalog"), chatEnv = await serviceEnvironment("chat"), runEnv = await serviceEnvironment("run-control");
const local = parseEnv(await readFile(resolve(root, ".env"), "utf8"));
assert.ok(!local.DEEPSEEK_MODEL || !local.LLM_MODEL || local.DEEPSEEK_MODEL === local.LLM_MODEL, "Conflicting model names in local configuration");
const requested = local.DEEPSEEK_MODEL || local.LLM_MODEL;
assert.ok(requested, "Model name required");
const name = ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"].includes(requested) ? "deepseek-flash" : requested;
const models = await discoverModelCatalog(runtime.DEEPSEEK_API_KEY, runtime.DEEPSEEK_BASE_URL);
const model = models.find(m => m.id === name); assert.ok(model, "Configured model is absent from the official catalog");
const accepted = new Set(name === "deepseek-flash" ? [name, "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"] : [name]);
const runs = new pg.Pool({ connectionString: runEnv.DATABASE_URL, max: 1 });
const chat = new pg.Pool({ connectionString: chatEnv.DATABASE_URL, max: 1 });
const catalog = postgres(catalogEnv.CATALOG_STUDIO_DATABASE_URL), repository = new CatalogRepository(catalog.db);
const report = { checkedAt: new Date().toISOString(), mode: apply ? "apply" : "plan", complete: false, model: { name, contextWindow: model.contextWindow, maxOutputTokens: model.maxTokens, thinking: "enabled", reasoningEffort: "high" }, definitions: [], reboundSessions: 0 };
try {
  if (!apply) {
    const definitions = (await catalog.db.query("SELECT DISTINCT ON (d.id) d.id,d.version,d.document->'model'->>'name' AS model,d.document->'execution' AS execution FROM catalog.definitions d JOIN catalog.tenant_definitions g ON g.definition_id=d.id AND g.definition_version=d.version WHERE g.tenant_id='local-dev' ORDER BY d.id,d.version DESC")).rows.filter(row => accepted.has(row.model));
    report.definitions = definitions.map(row => ({ id: row.id, currentVersion: row.version, currentExecution: row.execution }));
    report.reboundSessions = Number((await chat.query("SELECT count(*) AS count FROM chat.conversations WHERE tenant_id='local-dev' AND agent_definition_id=ANY($1::text[])", [definitions.map(row => row.id)])).rows[0].count);
    report.complete = true;
  } else {
  assert.equal(Number((await runs.query("SELECT count(*) AS count FROM run_control.runs WHERE tenant_id='local-dev' AND state IN ('queued','running')")).rows[0].count), 0, "Wait for queued/running tasks to finish before changing profiles");
  const mappings = await catalog.db.transaction(async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('local-dev'))");
    const rows = (await tx.query("SELECT DISTINCT ON (d.id) d.document,EXISTS(SELECT 1 FROM catalog.tenant_definitions g2 WHERE g2.tenant_id='local-dev' AND g2.definition_id=d.id AND g2.is_default) AS make_default FROM catalog.definitions d JOIN catalog.tenant_definitions g ON g.definition_id=d.id AND g.definition_version=d.version WHERE g.tenant_id='local-dev' ORDER BY d.id,d.version DESC")).rows;
    const updates = [];
    for (const row of rows) {
      const previous = AgentDefinition.parse(row.document);
      if (!accepted.has(previous.model.name)) continue;
      const execution = { maxTurns: 50, maxOutputTokens: model.maxTokens, timeoutSeconds: 3600 };
      let next = previous;
      if (previous.model.name !== name || JSON.stringify(previous.execution) !== JSON.stringify(execution)) {
        const latest = Number((await tx.query("SELECT max(version) AS version FROM catalog.definitions WHERE id=$1", [previous.id])).rows[0].version);
        next = AgentDefinition.parse({ ...previous, version: latest + 1, model: { ...previous.model, name }, execution });
        await repository.persist(tx, next, "local-dev", Boolean(row.make_default));
        await tx.query("UPDATE catalog.studio_agents SET version=$2,updated_at=now() WHERE id=$1 AND tenant_id='local-dev'", [next.id, next.version]);
      }
      updates.push({ previous, next });
    }
    for (const { next } of updates) await tx.query("UPDATE catalog.studio_agents SET base_version=$2 WHERE tenant_id='local-dev' AND base_id=$1", [next.id, next.version]);
    return updates;
  });
  await chat.query("BEGIN");
  try {
    for (const { previous, next } of mappings) {
      const changed = await chat.query("UPDATE chat.conversations SET agent_definition_version=$2,revision=revision+1 WHERE tenant_id='local-dev' AND agent_definition_id=$1 AND agent_definition_version<$2", [next.id, next.version]);
      report.reboundSessions += changed.rowCount;
      report.definitions.push({ id: next.id, fromVersion: previous.version, toVersion: next.version });
    }
    await chat.query("COMMIT");
  } catch (error) { await chat.query("ROLLBACK"); throw error; }
  for (const { next } of mappings) if (["local-agent", "local-workflow"].includes(next.id)) await writeFile(resolve(state, next.id + ".json"), JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  report.complete = true;
  }
} finally {
  await runs.end(); await chat.end(); await catalog.close();
  await mkdir(resolve(state, "test-reports"), { recursive: true });
  await writeFile(resolve(state, `test-reports/model-profile-${apply ? "latest" : "plan"}.json`), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(report));
}
