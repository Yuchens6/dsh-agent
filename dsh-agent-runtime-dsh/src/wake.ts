import { brokerOptions } from "@dsh-agent/contracts";
import { connect } from "@nats-io/transport-node";
import type { ExecutionPool } from "@dsh-agent/contracts";

// One notification wakes at most one idle slot. Keep one credit across a
// claim/wait race; a successful slot drains queued work without waiting.
export function idleQueue() {
  const waiters = new Set<() => void>();
  let credit = false;
  return {
    notify() {
      const next = waiters.values().next().value;
      if (next) next();
      else credit = true;
    },
    async wait(ms: number, signal: AbortSignal) {
      if (signal.aborted) return;
      if (credit) { credit = false; return; }
      await new Promise<void>(resolve => {
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          waiters.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        }
        waiters.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
    },
  };
}

export async function schedulerWake(url: string, token: string, pool: ExecutionPool, worker: string) {
  const nc = await connect(brokerOptions(url, token));
  const idle = idleQueue();
  const callback = (err: Error | null) => { if (!err) idle.notify(); };
  for (const lane of pool === "mixed" ? ["standard","heavy"] : [pool]) {
    nc.subscribe("agent.scheduler.ready." + lane, { queue: "dsh-idle-" + lane, callback });
  }
  nc.subscribe("agent.scheduler.ready.worker." + worker, { callback });
  return { wait: idle.wait, close: () => nc.close() };
}
