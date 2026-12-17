import { z } from "zod";
import { AdmissionError } from "./admission.js";

export const pressureEnv = z.object({
  CHAT_BROKER_GUARD: z.enum(["true", "false"]).default("true"),
  CHAT_BROKER_STOP_PERCENT: z.coerce.number().int().min(1).max(100).default(90),
  CHAT_BROKER_RESUME_PERCENT: z.coerce.number().int().min(0).max(99).default(80),
  CHAT_BROKER_MAX_AGE_SECONDS: z.coerce.number().int().positive().default(30),
  CHAT_OUTBOX_MAX_AGE_SECONDS: z.coerce.number().int().positive().default(10),
  CHAT_BROKER_STALE_SECONDS: z.coerce.number().int().min(5).default(10),
});

export interface BrokerSample {
  percent: number;
  messages: number;
  oldestSeconds: number;
  outboxSeconds: number;
  missingReplicas: number;
}

// Purely local admission. A failed sample never resets the last-known
// pressure or the timestamp. During recovery use a lower watermark.
export function brokerPressure(config: z.infer<typeof pressureEnv>, now = Date.now) {
  const enabled = config.CHAT_BROKER_GUARD === "true";
  const stop = config.CHAT_BROKER_STOP_PERCENT;
  const resume = config.CHAT_BROKER_RESUME_PERCENT;
  if (resume >= stop) throw new Error("CHAT_BROKER_RESUME_PERCENT must be below the stop watermark");
  let last: BrokerSample | undefined;
  let sampledAt = 0, saturated = false, rejected = 0, failures = 0;
  const stale = () => !last || now() - sampledAt >= config.CHAT_BROKER_STALE_SECONDS * 1000;
  const blocked = () => enabled && (saturated || stale());
  return {
    enabled,
    record(sample: BrokerSample, startedAt: number) {
      if (!Object.values(sample).every(n => Number.isFinite(n) && n >= 0)) throw new Error("Invalid pressure sample");
      const ageRatio = Math.max(sample.oldestSeconds / config.CHAT_BROKER_MAX_AGE_SECONDS,
        sample.outboxSeconds / config.CHAT_OUTBOX_MAX_AGE_SECONDS);
      saturated = saturated ? sample.percent > resume || ageRatio > 0.8 : sample.percent >= stop || ageRatio >= 1;
      last = sample;
      sampledAt = startedAt;
    },
    failed() { failures++; },
    check() {
      if (!blocked()) return;
      rejected++;
      throw new AdmissionError(3);
    },
    metrics() {
      return {
        broker_guard_enabled: Number(enabled),
        broker_blocked: Number(blocked()),
        broker_rejected_total: rejected,
        broker_probe_errors_total: failures,
        broker_probe_stale: Number(enabled && stale()),
        broker_usage_percent: last?.percent ?? 0,
        broker_requests_pending: last?.messages ?? 0,
        broker_oldest_seconds: last?.oldestSeconds ?? 0,
        broker_missing_replicas: last?.missingReplicas ?? 0,
      };
    },
  };
}
