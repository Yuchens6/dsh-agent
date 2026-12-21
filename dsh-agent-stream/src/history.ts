import type { JetStreamManager } from "@nats-io/jetstream";
import type { Delivery } from "./source.js";

// Both subjects live in the same stream and share the same cursor. Keep at
// most one buffered record per subject, including during a rolling rollback.
export async function* replay(manager: JetStreamManager, stream: string, subjects: string[],
  after: number | undefined, end: number, latest: boolean, closed: () => boolean): AsyncGenerator<Delivery> {
  if ((after ?? 0) >= end || closed()) return;
  const read = async (subject: string, next: number) => {
    if (next > end || closed()) return;
    const query = latest ? { last_by_subj: subject } : { seq: next, next_by_subj: subject };
    const msg = await manager.streams.getMessage(stream, query);
    if (!msg || msg.seq > end || msg.seq < next || msg.subject !== subject) return;
    return { sequence: msg.seq, event: msg.json() };
  };
  const heads = await Promise.all(subjects.map(subject => read(subject, (after ?? 0) + 1)));
  while (!closed()) {
    let selected = -1;
    for (const [index, head] of heads.entries()) {
      if (!head) continue;
      if (selected < 0 || (latest ? head.sequence > heads[selected]!.sequence : head.sequence < heads[selected]!.sequence))
        selected = index;
    }
    if (selected < 0) return;
    const head = heads[selected]!;
    yield head;
    if (latest) return;
    heads[selected] = await read(subjects[selected]!, head.sequence + 1);
  }
}
