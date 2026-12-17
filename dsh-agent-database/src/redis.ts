import { createClient, RESP_TYPES } from "redis";
import { observed } from "@dsh-agent/observability";

export interface SharedCache {
  get(key: string, maxBytes: number): Promise<{ bytes: Buffer; ttlMs: number } | null>;
  set(key: string, bytes: Buffer, ttlMs: number): Promise<void>;
  close(): void;
}

export interface RateLimitCounter {
  increment(key: string, windowMs: number): Promise<{ count: number; ttlMs: number }>;
  close(): void;
}

// Bound response allocation and inspect expiry atomically, including when an operator has
// accidentally written an oversized/non-expiring entry into this cache namespace.
const readScript = `local n=redis.call('STRLEN',KEYS[1])
if n>tonumber(ARGV[1]) then return {false,-1} end
return {redis.call('GET',KEYS[1]),redis.call('PTTL',KEYS[1])}`;

const rateLimitScript = `local c=redis.call('INCR',KEYS[1])
if c==1 then redis.call('PEXPIRE',KEYS[1],tonumber(ARGV[1])) end
local ttl=redis.call('PTTL',KEYS[1])
if ttl<0 then redis.call('PEXPIRE',KEYS[1],tonumber(ARGV[1])); ttl=tonumber(ARGV[1]) end
return {c,ttl}`;

type RedisOptions = { timeoutMs?: number; retryMs?: number; maxInFlight?: number };
export function redisCommands(url: string, options: RedisOptions = {}) {
  const timeoutMs = options.timeoutMs ?? 200, retryMs = options.retryMs ?? 5000, maxInFlight = options.maxInFlight ?? 64;
  for (const n of [timeoutMs, retryMs, maxInFlight]) if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid Redis limits");
  const makeClient = () => createClient({ url, RESP: 2, disableClientInfo: true, disableOfflineQueue: true, commandsQueueMaxLength: maxInFlight,
    socket: { connectTimeout: timeoutMs, reconnectStrategy: false } }).on("error", () => { /* sanitized errors counted by caller */ });
  type Client = ReturnType<typeof makeClient>;
  let client: Client | undefined, connecting: Promise<unknown> | undefined, retryAt = 0, active = 0, closed = false;
  function discard(target: Client) {
    if (client !== target) return;
    client = undefined; connecting = undefined; retryAt = Date.now() + retryMs;
    if (target.isOpen) target.destroy();
  }
  async function command<T>(args: (string | Buffer)[]): Promise<T> {
    if (closed || Date.now() < retryAt || active >= maxInFlight) throw new Error("Shared cache unavailable");
    active++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let target: Client | undefined;
    try {
      if (!client) {
        client = makeClient();
        connecting = client.connect();
      }
      target = client;
      // A hard deadline also covers commands already written to a stalled socket. The
      // client's queue timeout alone does not. Never retry business operations here.
      return await Promise.race([
        (async () => {
          await connecting;
          return target!.sendCommand<T>(args, { typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer } });
        })(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Shared cache timeout")), timeoutMs); }),
      ]);
    } catch {
      if (target) discard(target);
      throw new Error("Shared cache unavailable");
    } finally { if (timer) clearTimeout(timer); active--; }
  }
  return { command, close() { closed = true; if (client) discard(client); } };
}

export function redisCache(url: string, options: RedisOptions = {}): SharedCache {
  const { command, close } = redisCommands(url, options);
  return {
    async get(key, maxBytes) {
      const result = await observed("redis.get", () => command<[Buffer | null, number]>(["EVAL", readScript, "1", key, String(maxBytes)]), {"db.system.name":"redis"});
      if (!Array.isArray(result) || !Buffer.isBuffer(result[0]) || !Number.isFinite(result[1]) || result[1] <= 0) return null;
      return { bytes: result[0], ttlMs: result[1] };
    },
    async set(key, bytes, ttlMs) { await observed("redis.set", () => command(["SET", key, bytes, "PX", String(ttlMs)]), {"db.system.name":"redis"}); },
    close,
  };
}

/**
 * Atomic fixed-window counter backed by Redis with hard deadline & circuit-breaker semantics.
 */
export function redisRateLimitCounter(
  url: string,
  options: { timeoutMs?: number; retryMs?: number; maxInFlight?: number } = {},
): RateLimitCounter {
  const timeoutMs = options.timeoutMs ?? 150;
  const retryMs = options.retryMs ?? 5000;
  const maxInFlight = options.maxInFlight ?? 128;
  for (const n of [timeoutMs, retryMs, maxInFlight]) {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid Redis rate-limit options");
  }
  const makeClient = () =>
    createClient({
      url,
      RESP: 2,
      disableClientInfo: true,
      disableOfflineQueue: true,
      commandsQueueMaxLength: maxInFlight,
      socket: { connectTimeout: timeoutMs, reconnectStrategy: false },
    }).on("error", () => {});
  type Client = ReturnType<typeof makeClient>;
  let client: Client | undefined;
  let connecting: Promise<unknown> | undefined;
  let retryAt = 0;
  let active = 0;
  let closed = false;

  function discard(target: Client) {
    if (client !== target) return;
    client = undefined;
    connecting = undefined;
    retryAt = Date.now() + retryMs;
    if (target.isOpen) target.destroy();
  }

  return {
    async increment(key: string, windowMs: number) {
      if (closed || Date.now() < retryAt || active >= maxInFlight) {
        throw new Error("Rate-limit store unavailable");
      }
      active++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let target: Client | undefined;
      try {
        if (!client) {
          client = makeClient();
          connecting = client.connect();
        }
        target = client;
        const result = await Promise.race([
          (async () => {
            await connecting;
            return target!.sendCommand<[number, number]>(["EVAL", rateLimitScript, "1", key, String(windowMs)]);
          })(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Rate-limit timeout")), timeoutMs);
          }),
        ]);
        if (!Array.isArray(result) || !Number.isFinite(Number(result[0])) || !Number.isFinite(Number(result[1]))) {
          throw new Error("Unexpected rate-limit reply");
        }
        return { count: Number(result[0]), ttlMs: Math.max(1, Number(result[1])) };
      } catch {
        if (target) discard(target);
        throw new Error("Rate-limit store unavailable");
      } finally {
        if (timer) clearTimeout(timer);
        active--;
      }
    },
    close() {
      closed = true;
      if (client) discard(client);
    },
  };
}
