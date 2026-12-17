import { setTimeout as pause } from "node:timers/promises";
import { DeliverPolicy, type JetStreamClient } from "@nats-io/jetstream";
import type { Fanout } from "./fanout.js";

// A new ordered reader starts at the live edge. Disconnect old mailboxes
// first so each client can replay its own gap from its durable cursor.
export async function eventReader(js: JetStreamClient, stream: string, hub: Fanout) {
  const stopped = new AbortController();
  const { signal } = stopped;

  async function open() {
    const consumer = await js.consumers.get(stream, {
      deliver_policy: DeliverPolicy.New, inactive_threshold: 120_000_000_000,
    });
    const messages = await consumer.consume({ max_messages: 256 });
    return { consumer, messages };
  }

  let reader: Awaited<ReturnType<typeof open>> | undefined = await open();
  async function supervise() {
    while (true) {
      try {
        reader ??= await open();
        if (signal.aborted) break;
        for await (const msg of reader.messages) {
          if (signal.aborted) break;
          if (!msg.subject.startsWith("agent.events.")) continue;
          try {
            hub.send(msg.subject.slice("agent.events.".length),
              { sequence: msg.seq, event: msg.json() }, msg.data.length);
          } catch { /* Ignore malformed packets. */ }
        }
      } catch { /* Reopen on reader failure, including failed retries. */ }
      finally {
        const old = reader;
        reader = undefined;
        hub.close();
        if (old) {
          void old.messages.close();
          await old.consumer.delete().catch(() => {});
        }
      }
      if (signal.aborted) break;
      await pause(1000, undefined, { signal }).catch(() => {});
      if (signal.aborted) break;
    }
  }
  const done = supervise();
  return {
    ready: () => Boolean(reader) && !signal.aborted,
    async close() {
      stopped.abort();
      hub.close();
      void reader?.messages.close();
      await done;
    },
  };
}
