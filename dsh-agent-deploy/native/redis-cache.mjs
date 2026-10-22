// Local-only Redis configuration; never print credentials or pass them on command lines.
import { readFile, writeFile, access } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { redisCache } from "../../dsh-agent-database/dist/index.js";
import { state } from "./platform.mjs";

const configPath=resolve(state,"redis-cache.json");
export async function redisEnvironment() {
  try { return JSON.parse(await readFile(configPath,"utf8")); }
  catch(error) { if(error.code==="ENOENT") return null; throw error; }
}
async function setup() {
  await access(resolve(state,"settings.json")); // Use the existing ACL-restricted native directory.
  let config=await redisEnvironment();
  if (!config) {
    config={DB_CACHE_REDIS_URL:`redis://:${randomBytes(32).toString("hex")}@127.0.0.1:6379`,
      DB_CACHE_ENCRYPTION_KEY:randomBytes(32).toString("hex"),DB_CACHE_NAMESPACE:"dsh-native",
      DB_CACHE_L1_ENABLED:"true",DB_CACHE_L1_TTL_MS:"2000",DB_CACHE_REDIS_TIMEOUT_MS:"200"};
    await writeFile(configPath,JSON.stringify(config,null,2)+"\n",{mode:0o600,flag:"wx"});
  }
  const url=new URL(config.DB_CACHE_REDIS_URL);
  if(url.hostname!=="127.0.0.1" || url.port!=="6379" || !/^[a-f0-9]{64}$/.test(url.password)) throw new Error("Unexpected local Redis configuration");
  const text=["bind 127.0.0.1","protected-mode yes","port 6379",`requirepass ${url.password}`,
    "maxmemory 128mb","maxmemory-policy allkeys-lru",'save ""',"appendonly no","daemonize no","loglevel warning"].join("\n")+"\n";
  await writeFile(resolve(state,"redis-cache.conf"),text,{mode:0o600});
  console.log("Redis cache configuration ready; private credentials retained in .local/native.");
}
async function health() {
  const config=await redisEnvironment(); if(!config) throw new Error("Redis is not configured");
  const store=redisCache(config.DB_CACHE_REDIS_URL,{timeoutMs:1000});
  try { await store.get("dsh-native:health:nonexistent",1); console.log("Redis authenticated connection ready (127.0.0.1:6379)."); }
  finally {store.close();}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    if(process.argv[2]==="setup") await setup();
    else if(process.argv[2]==="health") await health();
    else throw new Error("Expected setup or health");
  } catch { console.error("Local Redis setup/health failed; credentials withheld. Inspect local configuration and process status."); process.exitCode=1; }
}
