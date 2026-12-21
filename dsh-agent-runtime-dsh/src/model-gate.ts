import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { checkRedisUrl, redisCommands } from "@dsh-agent/database";
import { z } from "zod";

const settings = z.object({
  MODEL_LOCAL_CONCURRENCY: z.coerce.number().int().positive().optional(),
  MODEL_GLOBAL_CONCURRENCY: z.coerce.number().int().nonnegative().default(0),
  MODEL_RPM: z.coerce.number().int().nonnegative().default(0),
  MODEL_TPM: z.coerce.number().int().nonnegative().default(0),
  MODEL_TOKEN_RESERVATION: z.coerce.number().int().positive().default(1024),
  MODEL_LIMIT_NAMESPACE: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).default("deepseek"),
  MODEL_LIMIT_REDIS_URL: z.string().optional(),
});

// Redis TIME keeps the fixed minute identical across workers. All keys use one
// cluster slot. A unique owner is the only party allowed to renew or release.
const script = `
local t=redis.call("TIME")
local now=t[1]*1000+math.floor(t[2]/1000)
local minute=math.floor(now/60000)
local active,rate=KEYS[1],KEYS[2]
local action,owner=ARGV[1],ARGV[2]
local maximum,rpm,tpm,reserve=tonumber(ARGV[3]),tonumber(ARGV[4]),tonumber(ARGV[5]),tonumber(ARGV[6])
redis.call("ZREMRANGEBYSCORE",active,"-inf",now)
local held=redis.call("ZSCORE",active,owner)
if action=="release" then
  if redis.call("ZREM",active,owner)==1 and tonumber(ARGV[7])==minute and tonumber(ARGV[8])>=0
    and tonumber(redis.call("HGET",rate,"minute"))==minute then
    redis.call("HINCRBY",rate,"tokens",tonumber(ARGV[8])-reserve)
  end
  return 1
end
if action=="renew" and not held then return 0 end
if action=="probe" or (action=="take" and not held) then
  if maximum>0 and redis.call("ZCARD",active)>=maximum then return 0 end
  if tonumber(redis.call("HGET",rate,"minute"))~=minute then
    if action=="probe" then return 1 end
    redis.call("HSET",rate,"minute",minute,"calls",0,"tokens",0)
    redis.call("PEXPIRE",rate,120000)
  end
  if rpm>0 and tonumber(redis.call("HGET",rate,"calls"))>=rpm then return -1 end
  if tpm>0 and tonumber(redis.call("HGET",rate,"tokens"))+reserve>tpm then return -1 end
  if action=="probe" then return 1 end
  redis.call("HINCRBY",rate,"calls",1)
  redis.call("HINCRBY",rate,"tokens",reserve)
end
redis.call("ZADD",active,now+30000,owner)
redis.call("PEXPIRE",active,60000)
return minute`;

export type Permit = (actual?: number) => Promise<void>;
export type ModelGate = { acquire(signal: AbortSignal, lost: () => void): Promise<Permit> };

export function modelGate(slots: number, env: NodeJS.ProcessEnv = process.env) {
  const opt = settings.parse(env);
  const localMax = opt.MODEL_LOCAL_CONCURRENCY ?? slots;
  const shared = opt.MODEL_GLOBAL_CONCURRENCY || opt.MODEL_RPM || opt.MODEL_TPM;
  if (shared && !opt.MODEL_LIMIT_REDIS_URL) throw new Error("Model limits require MODEL_LIMIT_REDIS_URL");
  if (opt.MODEL_TPM && opt.MODEL_TOKEN_RESERVATION > opt.MODEL_TPM) throw new Error("TPM reservation exceeds budget");
  if (shared) checkRedisUrl(opt.MODEL_LIMIT_REDIS_URL!, env);
  const redis = shared ? redisCommands(opt.MODEL_LIMIT_REDIS_URL!) : undefined;
  const prefix = "dsh:model:{" + opt.MODEL_LIMIT_NAMESPACE + "}";
  let local = 0;
  const limits = ["EVAL", script, "2", prefix + ":active", prefix + ":rate"];
  const budgets = [opt.MODEL_GLOBAL_CONCURRENCY, opt.MODEL_RPM, opt.MODEL_TPM, opt.MODEL_TOKEN_RESERVATION].map(String);
  // Availability is advisory. A real permit is still required for every model call.
  // Share a probe across slots and cache only saturation, never an available permit.
  let pending: Promise<number> | undefined;
  let blockedUntil = 0;
  async function claimDelay() {
    if (local >= localMax) return 100;
    if (!redis) return 0;
    const left = blockedUntil - performance.now();
    if (left > 0) return Math.ceil(left);
    pending ??= redis.command<number>([...limits, "probe", "-", ...budgets]).then(status => {
      const delay = status > 0 ? 0 : status < 0 ? 1000 : 150;
      blockedUntil = performance.now() + delay;
      return delay;
    }).finally(() => { pending = undefined; });
    return pending;
  }
  async function acquire(signal: AbortSignal, lost: () => void): Promise<Permit> {
    const owner = randomUUID();
    let minute = 0, released = false;
    const evalLimit = (action: string, actual = -1) => redis!.command<number>([...limits, action, owner, ...budgets, String(minute), String(actual)]);
    while (local >= localMax) await pause(50, undefined, { signal });
    signal.throwIfAborted();
    local++;
    let renewal: ReturnType<typeof setInterval> | undefined;
    async function release(actual?: number) {
      if (released) return;
      released = true;
      clearInterval(renewal);
      local--;
      if (redis && minute > 0) await evalLimit("release", actual).catch(() => {});
    }
    try {
      if (redis) {
        while ((minute = await evalLimit("take")) <= 0) {
          await pause((minute < 0 ? 1000 : 150) + Math.random() * 150, undefined, { signal });
        }
        renewal = setInterval(async () => {
          try { if (!await evalLimit("renew") && !released) lost(); }
          catch { if (!released) lost(); }
        }, 10000);
        renewal.unref();
      }
      signal.throwIfAborted();
      return release;
    } catch (error) { await release(); throw error; }
  }
  return { acquire, claimDelay, close: () => redis?.close() };
}
