import { createClient, RESP_TYPES } from "redis";
import { observed } from "@dsh-agent/observability";

export interface SharedCache {
  get(key: string, maxBytes: number): Promise<{ bytes: Buffer; ttlMs: number } | null>;
  set(key: string, bytes: Buffer, ttlMs: number): Promise<void>;
  close(): void;
}

// Bound response allocation and inspect expiry atomically, including when an operator has
// accidentally written an oversized/non-expiring entry into this cache namespace.
const readScript = `local n=redis.call('STRLEN',KEYS[1])
if n>tonumber(ARGV[1]) then return {false,-1} end
return {redis.call('GET',KEYS[1]),redis.call('PTTL',KEYS[1])}`;

export function redisCache(url: string, options: { timeoutMs?: number; retryMs?: number; maxInFlight?: number } = {}): SharedCache {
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
  return {
    async get(key, maxBytes) {
      const result = await observed("redis.get", () => command<[Buffer | null, number]>(["EVAL", readScript, "1", key, String(maxBytes)]), {"db.system.name":"redis"});
      if (!Array.isArray(result) || !Buffer.isBuffer(result[0]) || !Number.isFinite(result[1]) || result[1] <= 0) return null;
      return { bytes: result[0], ttlMs: result[1] };
    },
    async set(key, bytes, ttlMs) { await observed("redis.set", () => command(["SET", key, bytes, "PX", String(ttlMs)]), {"db.system.name":"redis"}); },
    close() { closed = true; if (client) discard(client); },
  };
}
