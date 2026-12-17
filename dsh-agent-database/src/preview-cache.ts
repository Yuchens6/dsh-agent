import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { redisCache } from "./redis.js";

// Use a distinct derived key and bind the ciphertext to the entire ownership scope.
export function previewCache(env: NodeJS.ProcessEnv = process.env) {
  const url = env.PREVIEW_REDIS_URL;
  if (!url) return;
  const secret = env.PREVIEW_ENCRYPTION_KEY;
  if (!secret || secret.length < 32) throw new Error("PREVIEW_ENCRYPTION_KEY required");
  checkRedisUrl(url, env);
  const key = createHmac("sha256", secret).update("dsh:preview:v2").digest();
  const name = (scope: string) => "dsh:preview:v2:" + createHash("sha256").update(scope).digest("hex");
  const cache = redisCache(url, { timeoutMs: 150 });
  return {
    async save(scope: string, data: Buffer) {
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(scope));
      const bytes = Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
      if (bytes.length <= 128 * 1024) await cache.set(name(scope), bytes, 600_000);
    },
    async read(scope: string) {
      const entry = await cache.get(name(scope), 128 * 1024);
      if (!entry) return;
      const b = entry.bytes, cipher = createDecipheriv("aes-256-gcm", key, b.subarray(0,12));
      cipher.setAAD(Buffer.from(scope));
      cipher.setAuthTag(b.subarray(-16));
      return JSON.parse(Buffer.concat([cipher.update(b.subarray(12,-16)), cipher.final()]).toString());
    },
    close: cache.close,
  };
}

export function checkRedisUrl(value: string, env = process.env) {
  const url = new URL(value);
  if (!["redis:", "rediss:"].includes(url.protocol)) throw new Error("Invalid Redis URL");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (env.NODE_ENV === "production" && (!url.password || (!local && url.protocol !== "rediss:"))) {
    throw new Error("Production Redis requires authentication and remote TLS");
  }
}
