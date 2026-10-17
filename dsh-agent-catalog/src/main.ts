import { z } from "zod";
import { postgres } from "./database.js";
import { CatalogRepository } from "./repository.js";
import { createCatalogApp } from "./app.js";
import { serviceVerifier } from "./auth.js";
import { StudioRepository } from "./studio.js";
import { SkillRepository } from "./skills.js";
import { skillStorage } from "./skill-storage.js";
const env = z.object({
  DATABASE_URL: z.string().min(1), API_CATALOG_SECRET: z.string().min(32),
  CHAT_CATALOG_SECRET: z.string().min(32), PORT: z.coerce.number().int().default(8080),
  HOST: z.enum(["127.0.0.1", "0.0.0.0"]).default("0.0.0.0"),
  RUN_CONTROL_CATALOG_SECRET: z.string().min(32),
  CATALOG_STUDIO_DATABASE_URL: z.string().min(1).optional(),
  SKILL_S3_ENDPOINT: z.string().url().optional(), SKILL_S3_REGION: z.string().default("us-east-1"),
  SKILL_S3_BUCKET: z.string().optional(), SKILL_S3_ACCESS_KEY: z.string().optional(), SKILL_S3_SECRET_KEY: z.string().optional(),
}).parse(process.env);
const { db, close } = postgres(env.DATABASE_URL);
const writer = env.CATALOG_STUDIO_DATABASE_URL ? postgres(env.CATALOG_STUDIO_DATABASE_URL) : undefined;
const configured = [env.SKILL_S3_ENDPOINT, env.SKILL_S3_BUCKET, env.SKILL_S3_ACCESS_KEY, env.SKILL_S3_SECRET_KEY];
if (configured.some(Boolean) && (!writer || !configured.every(Boolean))) throw new Error("Complete skill storage and catalog writer configuration required");
const blobs = configured.every(Boolean) ? skillStorage({ endpoint: env.SKILL_S3_ENDPOINT!, region: env.SKILL_S3_REGION,
  bucket: env.SKILL_S3_BUCKET!, accessKeyId: env.SKILL_S3_ACCESS_KEY!, secretAccessKey: env.SKILL_S3_SECRET_KEY! }) : undefined;
const credentials = { api: env.API_CATALOG_SECRET, chat: env.CHAT_CATALOG_SECRET, runControl: env.RUN_CONTROL_CATALOG_SECRET };
const app = createCatalogApp({
  repository: new CatalogRepository(db),
  authenticate: serviceVerifier(credentials), logger: true,
  studio: writer ? new StudioRepository(writer.db) : undefined,
  authenticateStudio: serviceVerifier(credentials, ["dsh-agent-api"]),
  skills: blobs && writer ? new SkillRepository(writer.db, blobs) : undefined,
  authenticateSkills: serviceVerifier(credentials, ["dsh-agent-api"]),
  authenticateSkillExecution: serviceVerifier(credentials, ["dsh-agent-run-control"]),
  ready: async () => {
    const result = await db.query("SELECT version FROM catalog.schema_migrations WHERE version=1");
    if (!result.rows.length) throw new Error("Missing migration");
    if (writer && !(await writer.db.query("SELECT version FROM catalog.schema_migrations WHERE version=2")).rows.length) throw new Error("Missing studio migration");
    if (blobs && !(await db.query("SELECT version FROM catalog.schema_migrations WHERE version=4")).rows.length) throw new Error("Missing skill lifecycle migration");
  },
});
await app.listen({ host: env.HOST, port: env.PORT });
let stopping = false;
async function stop() { if (stopping) return; stopping = true; await app.close(); await close(); await writer?.close(); blobs?.close(); }
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
