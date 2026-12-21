import { checkRedisUrl, redisCache } from "@dsh-agent/database";
import { createWebApp } from "./app.js";
import { postgres, sessionStore } from "./sessions.js";
if (!process.env.DATABASE_URL || !process.env.WEB_SESSION_ENCRYPTION_KEY) throw new Error("Web requires DATABASE_URL and WEB_SESSION_ENCRYPTION_KEY");
const database = postgres(process.env.DATABASE_URL);
const redisUrl = process.env.WEB_SESSION_REDIS_URL;
if (redisUrl) checkRedisUrl(redisUrl);
const snapshots = redisUrl ? redisCache(redisUrl, { timeoutMs: 100, maxInFlight: 512 }) : undefined;
const sessions = sessionStore(database.db, process.env.WEB_SESSION_ENCRYPTION_KEY, snapshots);
await sessions.ready();
const port = Number(process.env.PORT ?? 3000);
const app = createWebApp({ apiUrl: process.env.API_URL ?? "http://127.0.0.1:8080",
  streamNodes: process.env.STREAM_URLS?.split(",").map(v => v.trim()),
  streamUrl: process.env.STREAM_URL ?? "http://127.0.0.1:8082", issuer: process.env.IAM_ISSUER ?? "http://127.0.0.1:8081/realms/agent-local",
  publicOrigin: process.env.WEB_ORIGIN ?? "http://localhost:3000", clientId: process.env.IAM_CLIENT_ID ?? "agent-web",
  emailClientId: process.env.IAM_EMAIL_CLIENT_ID || undefined, sessions,
  idleMs: Number(process.env.WEB_SESSION_IDLE_SECONDS ?? 1800) * 1000,
  absoluteMs: Number(process.env.WEB_SESSION_ABSOLUTE_SECONDS ?? 43200) * 1000 });
app.addHook("preClose", async () => { console.log("Web authentication cleanup completed"); });
app.addHook("onClose", async () => { console.log("Web HTTP drain completed"); snapshots?.close(); await database.close(); });
await app.listen({ host: process.env.HOST ?? "127.0.0.1", port });
console.log(`Agent Studio: ${process.env.WEB_ORIGIN ?? "http://localhost:3000"}`);
const stop = async () => {
  const started = Date.now(); console.log("Web graceful shutdown requested");
  await app.close(); console.log(`Web graceful shutdown completed in ${Date.now() - started}ms`);
};
process.once("SIGINT", () => void stop()); process.once("SIGTERM", () => void stop());
