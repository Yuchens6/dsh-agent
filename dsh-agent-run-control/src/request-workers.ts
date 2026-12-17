import { setTimeout as pause } from "node:timers/promises";
import {
  consumeWithSessionOrder, requestBindings,
  type RequestDelivery, type ShardedConsumerOptions,
} from "./consumer.js";

type Reader = AsyncIterable<RequestDelivery> & { close(): Promise<unknown> };
type Binding = ReturnType<typeof requestBindings>[number];

export function requestWorkers(
  options: ShardedConsumerOptions,
  signal: AbortSignal,
  open: (binding: Binding) => Promise<Reader>,
  process: (message: RequestDelivery) => Promise<void>,
  warn: (label: string, reason: string) => void,
  retryMs = 2000,
) {
  const bindings = requestBindings(options);
  const active = new Set<Reader>();
  function close(reader: Reader) { void reader.close().catch(() => {}); }
  const stop = () => { for (const reader of active) close(reader); };
  signal.addEventListener("abort", stop, { once: true });

  async function run(binding: Binding) {
    while (!signal.aborted) {
      let reader: Reader | undefined;
      try {
        reader = await open(binding);
        if (signal.aborted) break;
        active.add(reader);
        await consumeWithSessionOrder(reader, binding.maxAckPending, process,
          () => warn(binding.label, "Run admission failed; request remains retryable"), () => signal.aborted);
      } catch { /* Both EOF and iterator failure require a fresh pull. */ }
      finally {
        if (reader) { active.delete(reader); close(reader); }
      }
      if (!signal.aborted) {
        warn(binding.label, "Request reader stopped; reconnect scheduled");
        await pause(retryMs, undefined, { signal }).catch(() => {});
      }
    }
  }

  return {
    ready: () => !signal.aborted && active.size === bindings.length,
    done: Promise.all(bindings.map(run)).finally(() => signal.removeEventListener("abort", stop)),
  };
}
