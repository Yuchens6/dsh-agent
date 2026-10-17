// Operator-only publishing entrypoint. Never registered as an agent tool or public HTTP route.
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { postgres } from "./database.js";
import { preparePublication, publishPostgres } from "./publication.js";
import { readJsonFile, writePublication } from "./publication-store.js";

const args = parseArgs({ options: { file: { type: "string" }, out: { type: "string" }, targets: { type: "string", default: "postgres,lightrag" },
  publish: { type: "boolean", default: false }, "allow-embedding-egress": { type: "boolean", default: false },
  python: { type: "string", default: "python" }, "lightrag-state": { type: "string" } } });
const report: { complete: boolean; phase: string; releaseId?: string; targets: unknown[]; error?: string } = { complete: false, phase: "validate", targets: [] };
let directory: string | undefined;
try {
  if (!args.values.file || !args.values.out) throw new Error("Specify --file and --out");
  const targets = args.values.targets!.split(",");
  if (!targets.length || new Set(targets).size !== targets.length || targets.some(target => !["postgres", "lightrag"].includes(target))) throw new Error("INVALID_TARGETS");
  // Preflight all configured targets before the first database/network write.
  if (args.values.publish && targets.includes("postgres") && !process.env.KNOWLEDGE_PUBLISH_DATABASE_URL) throw new Error("MISSING_POSTGRES_PUBLISH_CREDENTIAL");
  if (args.values.publish && targets.includes("lightrag") && (!args.values["lightrag-state"] || !args.values["allow-embedding-egress"])) throw new Error("LIGHTRAG_REQUIRES_STATE_AND_EXPLICIT_EMBEDDING_EGRESS");
  if (args.values.publish && targets.includes("lightrag")) {
    for (const key of ["BASE_URL", "API_KEY", "MODEL", "DIM"]) if (!process.env["KNOWLEDGE_PUBLISH_EMBEDDING_" + key]) throw new Error("MISSING_EMBEDDING_CONFIGURATION");
    const url = new URL(process.env.KNOWLEDGE_PUBLISH_EMBEDDING_BASE_URL!);
    if (url.username || url.password || url.search || url.hash || !["http:", "https:"].includes(url.protocol) ||
      (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error("INVALID_EMBEDDING_ORIGIN");
    const dim = Number(process.env.KNOWLEDGE_PUBLISH_EMBEDDING_DIM);
    if (!Number.isInteger(dim) || dim < 1 || dim > 65536) throw new Error("INVALID_EMBEDDING_DIMENSION");
  }
  const publication = preparePublication(await readJsonFile(resolve(args.values.file), 16 * 1024 * 1024));
  report.releaseId = publication.manifest.releaseId; report.phase = "package";
  directory = await writePublication(resolve(args.values.out), publication);
  if (!args.values.publish) { report.targets = targets.map(backend => ({ backend, state: "prepared" })); }
  else {
    // No distributed transaction or automatic activation: partial success remains staged and retryable.
    if (targets.includes("postgres")) {
      report.phase = "postgres";
      const database = postgres(process.env.KNOWLEDGE_PUBLISH_DATABASE_URL!, { readOnly: false, max: 1 });
      try { report.targets.push(await publishPostgres(database, publication)); } finally { await database.close(); }
    }
    if (targets.includes("lightrag")) {
      report.phase = "lightrag";
      const state = resolve(args.values["lightrag-state"]!); await mkdir(state, { recursive: true, mode: 0o700 });
      const bridge = fileURLToPath(new URL("../scripts/publish_lightrag.py", import.meta.url));
      const python = /[\\/]/.test(args.values.python!) ? resolve(args.values.python!) : args.values.python!;
      await new Promise<void>((done, fail) => {
        const child = spawn(python, [bridge, "--package", directory!, "--state-dir", state, "--allow-embedding-egress"],
          { cwd: state, shell: false, windowsHide: true, stdio: ["ignore", "ignore", "ignore"] });
        const timer = setTimeout(() => { child.kill(); }, 30 * 60 * 1000); timer.unref();
        child.once("error", () => { clearTimeout(timer); fail(new Error("LIGHTRAG_PROCESS_START_FAILED")); });
        child.once("exit", code => { clearTimeout(timer); code === 0 ? done() : fail(new Error("LIGHTRAG_PUBLICATION_FAILED")); });
      });
      const acknowledgement = await readJsonFile(resolve(state, "releases", publication.manifest.releaseId + ".json"), 16384);
      if (acknowledgement.backend !== "lightrag" || acknowledgement.state !== "verified" || acknowledgement.sdkVersion !== "1.5.7" ||
        acknowledgement.releaseId !== publication.manifest.releaseId || acknowledgement.digest !== publication.manifest.digest) throw new Error("LIGHTRAG_PUBLICATION_FAILED");
      report.targets.push({ backend: "lightrag", state: "verified", releaseId: publication.manifest.releaseId });
    }
  }
  report.phase = args.values.publish ? "staged" : "prepared"; report.complete = true;
} catch (error) {
  // Do not serialize database URLs, raw SDK failures, file contents or child stderr.
  const safeCodes = ["INVALID_TARGETS", "MISSING_POSTGRES_PUBLISH_CREDENTIAL", "LIGHTRAG_REQUIRES_STATE_AND_EXPLICIT_EMBEDDING_EGRESS",
    "MISSING_EMBEDDING_CONFIGURATION", "INVALID_EMBEDDING_ORIGIN", "INVALID_EMBEDDING_DIMENSION", "ANNOTATION_VERSION_CONFLICT",
    "PUBLICATION_INTEGRITY_ERROR", "LIGHTRAG_PROCESS_START_FAILED", "LIGHTRAG_PUBLICATION_FAILED", "POSTGRES_VERIFICATION_FAILED", "EMPTY_ANNOTATION"];
  report.error = error instanceof Error && safeCodes.includes(error.message) ? error.message : "PUBLICATION_FAILED_CHECK_CONFIGURATION_AND_PRIVATE_STATE";
  process.exitCode = 1;
} finally {
  if (directory) {
    const receipt = await open(resolve(directory, "receipt-" + Date.now() + "-" + process.pid + ".json"), "wx", 0o600);
    try { await receipt.writeFile(JSON.stringify(report, null, 2) + "\n"); } finally { await receipt.close(); }
  }
  console.log(JSON.stringify(report));
}
