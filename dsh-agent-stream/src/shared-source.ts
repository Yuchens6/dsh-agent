import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { previewSubject, PublicEvent } from "@dsh-agent/contracts";
import { eventReader } from "./event-reader.js";
import { Fanout } from "./fanout.js";
import { CursorExpired, type EventSource, type Delivery } from "./source.js";

type Cache = { read(scope: string): Promise<unknown> };
// One ordered reader per instance for durable events. A viewer never creates
// a JetStream consumer. History is read by subject up to a fixed watermark.
export async function sharedSource(nc: NatsConnection, cache?: Cache, stream = "DSH_EVENTS") {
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

  const reader = await eventReader(js, stream, hub);
  const source: EventSource = {
    async open(actor, sessionId, after, liveOnly) {
      if (!reader.ready()) throw new Error("Event source offline");
      const scope = [actor.tenantId,actor.uid,sessionId].join(".");
      const box = hub.join(scope, listen(previewSubject(sessionId)));
      try {
        const info = await manager.streams.info(stream);
        const end = info.state.last_seq;
        if (after !== undefined && (after < info.state.first_seq - 1 || after > end)) throw new CursorExpired();
        const snapshot = await cache?.read(scope).catch(() => undefined);
        const subject = "agent.events." + scope;
        async function* history(): AsyncGenerator<Delivery> {
          // On fresh web connections, skip completed conversations and rely on
          // the concurrent run lookup. Legacy clients retain full replay.
          let next = (after ?? 0) + 1;
          while (!box.closed && next <= end) {
            const query = liveOnly && !after ? { last_by_subj: subject } : { seq: next, next_by_subj: subject };
            const msg = await manager.streams.getMessage(stream, query);
            if (!msg || msg.seq > end || msg.seq < next || msg.subject !== subject) break;
            next = msg.seq + 1;
            yield { sequence: msg.seq, event: msg.json() };
            if (liveOnly && !after) break;
          }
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
