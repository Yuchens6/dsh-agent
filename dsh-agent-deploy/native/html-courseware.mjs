// Publish the offline interactive HTML5 courseware preset to the local native catalog.
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { root, state, serviceEnvironment } from "./platform.mjs";
import { postgres } from "../../dsh-agent-catalog/dist/database.js";
import { CatalogRepository } from "../../dsh-agent-catalog/dist/repository.js";
import { AgentDefinition } from "../../dsh-agent-contracts/dist/index.js";

if (process.argv.length !== 3 || process.argv[2] !== "--publish") {
  throw new Error("Use --publish after building services");
}
const env = await serviceEnvironment("catalog");
const native = parseEnv(await readFile(resolve(state, ".env"), "utf8"));
const local = parseEnv(await readFile(resolve(root, ".env"), "utf8"));
const writerUrl = env.CATALOG_STUDIO_DATABASE_URL || native.CATALOG_DATABASE_URL;
if (!writerUrl) {
  throw new Error("Native catalog database URL required");
}
const rawDefinition = JSON.parse(
  await readFile(resolve(root, "dsh-agent-catalog/definitions/html-courseware-agent.v1.json"), "utf8"),
);
const modelName = local.LLM_MODEL || local.DEEPSEEK_MODEL || rawDefinition.model.name;
const definition = AgentDefinition.parse({
  ...rawDefinition,
  model: { provider: "deepseek-official", name: modelName },
});

const connection = postgres(writerUrl);
try {
  // Bump version automatically only if an older v1 with different prompt was previously published locally
  const repo = new CatalogRepository(connection.db);
  let targetDefinition = definition;
  const existing = (
    await connection.db.query(
      "SELECT max(version) AS max_version, (SELECT document FROM catalog.definitions WHERE id=$1 ORDER BY version DESC LIMIT 1) AS latest FROM catalog.definitions WHERE id=$1",
      [definition.id],
    )
  ).rows[0];
  if (existing?.max_version) {
    const normalizedExisting = JSON.stringify(AgentDefinition.parse(existing.latest));
    const candidateSameVer = AgentDefinition.parse({ ...definition, version: Number(existing.max_version) });
    if (normalizedExisting === JSON.stringify(candidateSameVer)) {
      targetDefinition = candidateSameVer;
    } else {
      targetDefinition = AgentDefinition.parse({ ...definition, version: Number(existing.max_version) + 1 });
    }
  }
  await repo.publish(targetDefinition, "local-dev", false);
  await mkdir(resolve(state, "test-reports"), { recursive: true });
  const report = {
    id: targetDefinition.id,
    version: targetDefinition.version,
    name: targetDefinition.name,
    model: targetDefinition.model.name,
    publishedAt: new Date().toISOString(),
  };
  await writeFile(resolve(state, "test-reports/html-courseware-publication.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  await connection.close();
}
