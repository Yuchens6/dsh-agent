import { observedFetch as fetch } from "@dsh-agent/observability";
import { loadSecretKeyring, QueueCapacitySnapshot, type Principal } from "@dsh-agent/contracts";
import { SignJWT } from "jose";
import { AdmissionError } from "./admission.js";

export interface BackpressureOptions {
  /** Base origin of dsh-agent-run-control, e.g. http://dsh-agent-run-control:8080 */
  runControlUrl: string;
  /** Secret or keyring for authenticating to Run Control capacity endpoint. */
  secret: string;
  /** Maximum total queued runs across all tenants before shedding new traffic. */
  maxQueuedGlobal: number;
  /** Maximum queued runs for a single tenant before shedding new traffic. */
  maxQueuedTenant: number;
  /** Short local micro-cache TTL in ms to avoid hammering Run Control per message (default 1000ms). */
  cacheTtlMs?: number;
  /** Whether to fail closed (reject new messages) when Run Control capacity probe is unreachable. */
  failClosed?: boolean;
  /** Retry-After header value in seconds when rejecting under backpressure (default 5s). */
  retryAfterSeconds?: number;
  /** Optional probe override for unit testing without network. */
  probe?: (tenantId: string) => Promise<QueueCapacitySnapshot>;
}

/**
 * Creates a downstream queue backpressure guard for Chat admission.
 * Prevents unbounded queue buildup in Run Control when workers or model providers slow down.
 */
export function queueBackpressureGuard(options: BackpressureOptions): (actor: Principal) => Promise<void> {
  if (!Number.isSafeInteger(options.maxQueuedGlobal) || options.maxQueuedGlobal < 1) {
    throw new Error("Invalid maxQueuedGlobal");
  }
  if (!Number.isSafeInteger(options.maxQueuedTenant) || options.maxQueuedTenant < 1) {
    throw new Error("Invalid maxQueuedTenant");
  }
  const cacheTtlMs = options.cacheTtlMs ?? 1000;
  const retryAfterSeconds = options.retryAfterSeconds ?? 5;
  const failClosed = options.failClosed ?? false;

  const probe =
    options.probe ??
    (() => {
      const origin = new URL(options.runControlUrl);
      if (
        !["http:", "https:"].includes(origin.protocol) ||
        origin.username ||
        origin.password ||
        origin.pathname !== "/" ||
        origin.search ||
        origin.hash
      ) {
        throw new Error("Run Control origin required for backpressure");
      }
      const keyring = loadSecretKeyring(options.secret);
      return async (tenantId: string): Promise<QueueCapacitySnapshot> => {
        const { kid, key } = keyring.signingKey();
        const token = await new SignJWT({})
          .setProtectedHeader({ alg: "HS256", typ: "JWT", kid })
          .setIssuer("dsh-agent-chat")
          .setAudience("dsh-agent-run-control")
          .setIssuedAt()
          .setExpirationTime("30s")
          .sign(key);
        const url = new URL(`/capacity/v1/depth?tenantId=${encodeURIComponent(tenantId)}`, origin);
        const response = await fetch(url, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(1500),
          headers: { authorization: "Bearer " + token },
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`Capacity probe rejected (${response.status})`);
        }
        return QueueCapacitySnapshot.parse(await response.json());
      };
    })();

  const cache = new Map<string, { snapshot: QueueCapacitySnapshot; expiresAt: number }>();

  return async (actor: Principal): Promise<void> => {
    const now = Date.now();
    const cached = cache.get(actor.tenantId);
    let snapshot: QueueCapacitySnapshot;

    if (cached && cached.expiresAt > now) {
      snapshot = cached.snapshot;
    } else {
      try {
        snapshot = await probe(actor.tenantId);
        // Bound cache size against unbounded tenant cardinality.
        if (cache.size >= 1024) cache.clear();
        cache.set(actor.tenantId, { snapshot, expiresAt: now + cacheTtlMs });
      } catch {
        if (failClosed) throw new AdmissionError(retryAfterSeconds);
        return;
      }
    }

    if (
      snapshot.queuedTotal >= options.maxQueuedGlobal ||
      snapshot.queuedTenant >= options.maxQueuedTenant
    ) {
      throw new AdmissionError(retryAfterSeconds);
    }
  };
}
