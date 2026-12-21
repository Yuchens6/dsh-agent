import { setTimeout as pause } from "node:timers/promises";
import { DeliverPolicy, type JetStreamClient } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import type { Fanout } from "./fanout.js";

// A new ordered reader starts at the live edge. Disconnect old mailboxes
// first so each client can replay its own gap from its durable cursor.
export async function eventReader(nc: NatsConnection, js: JetStreamClient, stream: string, hub: Fanout, filters?: string[]) {
  const stopped = new AbortController();
  const { signal } = stopped;

  async function open() {
    const consumer = await js.consumers.get(stream, {
      ...(filters ? { filter_subjects: filters } : {}),
      deliver_policy: DeliverPolicy.New, inactive_threshold: 120_000_000_000,
    });
    const messages = await consumer.consume({ max_messages: 256 });
    return { consumer, messages };
  }

  let reader: Awaited<ReturnType<typeof open>> | undefined = await open();
  let online = true, generation = 0;
  const statuses = nc.status();
  // The ordered iterator can survive a TCP reconnect without resuming
  // delivery. Fence the old generation even if the iterator never throws.
  async function watchTransport() {
    for await (const status of statuses) {
      if (signal.aborted) break;
      if (status.type === "disconnect" || status.type === "close") {
        online = false;
        generation++;
        hub.close();
        void reader?.messages.close();
      } else if (status.type === "reconnect") {
        online = true;
      }
    }
  }
  let activeGeneration = generation;
  const ready = () => online && Boolean(reader) && activeGeneration === generation && !signal.aborted;
  void watchTransport().catch(() => {
    online = false;
    hub.close();
    void reader?.messages.close();
  });
  async function supervise() {
    while (!signal.aborted) {
      if (!online) {
        await pause(250, undefined, { signal }).catch(() => {});
        continue;
      }
      try {
        activeGeneration = generation;
        reader ??= await open();
        if (!ready()) continue;
        for await (const msg of reader.messages) {
          if (!ready()) break;
          if (!msg.subject.startsWith("agent.events.")) continue;
          try {
            const parts = msg.subject.slice("agent.events.".length).split(".");
            if (parts.length === 4 && /^s\d+$/.test(parts[3]!)) parts.pop();
            if (parts.length !== 3) continue;
            hub.send(parts.join("."),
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
          if (online) await old.consumer.delete().catch(() => {});
        }
      }
      if (signal.aborted) break;
      await pause(1000, undefined, { signal }).catch(() => {});
      if (signal.aborted) break;
    }
  }
  const done = supervise();
  return {
    ready,
    async close() {
      stopped.abort();
      if ("stop" in statuses && typeof statuses.stop === "function") statuses.stop();
      hub.close();
      void reader?.messages.close();
      await done;
    },
  };
}
