import type { Principal } from "@dsh-agent/contracts";
import type { RateLimitCounter } from "@dsh-agent/database";

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface DistributedRateLimiter {
  check(actor: Principal): Promise<RateLimitDecision>;
  close?(): void;
}

export interface RateLimiterOptions {
  /** Maximum requests per authenticated user per window. */
  userLimitPerWindow: number;
  /** Maximum requests per tenant per window (defaults to 10x user limit). */
  tenantLimitPerWindow?: number;
  /** Fixed window length in milliseconds (default 60_000ms). */
  windowMs?: number;
  /** Optional shared counter (e.g. Redis) for cross-replica coordination. */
  shared?: RateLimitCounter;
  /** Maximum entries retained in the local fallback map. */
  maxLocalEntries?: number;
}

class LocalWindowStore {
  private readonly entries = new Map<string, { count: number; expiresAt: number }>();

  constructor(private readonly maxEntries: number) {}

  increment(key: string, windowMs: number, now = Date.now()): { count: number; ttlMs: number } {
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > now) {
      existing.count += 1;
      return { count: existing.count, ttlMs: Math.max(1, existing.expiresAt - now) };
    }
    if (this.entries.size >= this.maxEntries) {
      for (const [entryKey, entry] of this.entries) {
        if (entry.expiresAt <= now) this.entries.delete(entryKey);
        if (this.entries.size < this.maxEntries) break;
      }
      if (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, { count: 1, expiresAt: now + windowMs });
    return { count: 1, ttlMs: windowMs };
  }
}

/**
 * Cross-replica API rate limiter enforcing both per-user and per-tenant request ceilings.
 * Automatically falls back to a bounded local window when Redis is temporarily unreachable,
 * ensuring gateway availability while preserving abuse protection.
 */
export function createDistributedRateLimiter(options: RateLimiterOptions): DistributedRateLimiter {
  const userLimit = options.userLimitPerWindow;
  const tenantLimit = options.tenantLimitPerWindow ?? userLimit * 10;
  const windowMs = options.windowMs ?? 60_000;
  const maxLocalEntries = options.maxLocalEntries ?? 10_000;

  if (!Number.isSafeInteger(userLimit) || userLimit < 1) throw new Error("Invalid userLimitPerWindow");
  if (!Number.isSafeInteger(tenantLimit) || tenantLimit < userLimit) throw new Error("Invalid tenantLimitPerWindow");
  if (!Number.isSafeInteger(windowMs) || windowMs < 1000) throw new Error("Invalid windowMs");

  const local = new LocalWindowStore(maxLocalEntries);

  async function increment(key: string): Promise<{ count: number; ttlMs: number }> {
    if (options.shared) {
      try {
        return await options.shared.increment(key, windowMs);
      } catch {
        // Degrade safely to local bounded counter on shared store timeout/outage.
      }
    }
    return local.increment(key, windowMs);
  }

  return {
    async check(actor: Principal): Promise<RateLimitDecision> {
      const userKey = `dsh:rl:u:${actor.tenantId}:${actor.uid}`;
      const userResult = await increment(userKey);
      if (userResult.count > userLimit) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(userResult.ttlMs / 1000)) };
      }

      const tenantKey = `dsh:rl:t:${actor.tenantId}`;
      const tenantResult = await increment(tenantKey);
      if (tenantResult.count > tenantLimit) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(tenantResult.ttlMs / 1000)) };
      }

      return { allowed: true, retryAfterSeconds: 0 };
    },
    close() {
      options.shared?.close();
    },
  };
}
