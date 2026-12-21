import { replay } from "./history.js";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { eventSubject, streamPartition, previewSubject, PublicEvent } from "@dsh-agent/contracts";
import { eventReader } from "./event-reader.js";
import { Fanout } from "./fanout.js";
import { CursorExpired, type EventSource, type Delivery } from "./source.js";

type Cache = { read(scope: string): Promise<unknown> };
// One ordered reader per instance for durable events. A viewer never creates
// a JetStream consumer. History is read by subject up to a fixed watermark.
export async function sharedSource(nc: NatsConnection, cache?: Cache, stream = "DSH_EVENTS", partition = streamPartition()) {
  const manager = await jetstreamManager(nc, { timeout: 3000 });
  const js = jetstream(nc, { timeout: 3000 });
  const hub = new Fanout();
  const shards = new Map<string, { users: number; stop(): void }>();
  function listen(subject: string) {
    let shard = shards.get(subject);
    if (!shard) {
      const sub = nc.subscribe(subject, { callback(err, msg) {
        if (err) return;
        try {
          const parsed = PublicEvent.safeParse(msg.json());
          if (!parsed.success || !["run.output.preview.v2", "workspace.summary.changed.v1"].includes(parsed.data.eventType)) return;
          const event = parsed.data;
          if (previewSubject(event.sessionId) !== subject) return;
          hub.send([event.tenantId,event.ownerUid,event.sessionId].join("."), { sequence: 0, event, transient: true }, msg.data.length);
        } catch { /* Malformed transient packets have no cursor. */ }
      } });
      shard = { users: 0, stop: () => sub.unsubscribe() };
      shards.set(subject, shard);
    }
    shard.users++;
    return () => {
      if (--shard.users === 0) { shard.stop(); shards.delete(subject); }
    };
  }

  const reader = await eventReader(nc, js, stream, hub, partition.filters);
  // Attach all mailboxes before the request starts. Joining an in-flight
  // request would create a gap between its watermark and a later mailbox.
  let pending: Promise<{ first_seq: number; last_seq: number }> | undefined;
  function watermark() {
    pending ??= new Promise<{ first_seq: number; last_seq: number }>((resolve, reject) => {
      setImmediate(() => {
        pending = undefined;
        manager.streams.info(stream).then(info => resolve(info.state), reject);
      });
    });
    return pending;
  }
  const source: EventSource = {
    async open(actor, sessionId, after, liveOnly) {
      if (!partition.owns(sessionId)) throw new Error("Session belongs to a different stream node");
      if (!reader.ready()) throw new Error("Event source offline");
      const scope = [actor.tenantId,actor.uid,sessionId].join(".");
      const box = hub.join(scope, listen(previewSubject(sessionId)));
      try {
        const info = await watermark();
        const end = info.last_seq;
        if (after !== undefined && (after < info.first_seq - 1 || after > end)) throw new CursorExpired();
        const snapshot = await cache?.read(scope).catch(() => undefined);
        const subject = "agent.events." + scope;
        async function* history(): AsyncGenerator<Delivery> {
          // On fresh web connections, skip completed conversations and rely on
          // the concurrent run lookup. Legacy clients retain full replay.
          yield* replay(manager, stream, [subject, eventSubject(subject, sessionId, true)],
            after, end, Boolean(liveOnly && !after), () => box.closed);
          if (snapshot && !box.closed) yield { sequence: 0, event: snapshot, transient: true };
          // The mailbox was attached before reading the watermark. A delayed
          // reader can deliver the same record via both paths after failover.
          for await (const item of box) {
            if (item.transient || item.sequence > end) yield item;
          }
        }
        return { close: box.close, [Symbol.asyncIterator]: history };
      } catch (error) {
        await box.close();
        throw error;
      }
    },
  };
  return { source, ...reader };
}
