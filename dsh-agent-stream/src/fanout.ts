import type { Delivery, Subscription } from "./source.js";

// One bounded mailbox per HTTP response. Overflow disconnects only that reader;
// its last delivered JetStream cursor remains valid for recovery.
export function mailbox(detach: () => void, maxItems = 128, maxBytes = 512 * 1024) {
  const pending: { item: Delivery; size: number }[] = [];
  let bytes = 0, closed = false, wake: (() => void) | undefined;
  function close() {
    if (closed) return;
    closed = true;
    pending.length = 0;
    detach();
    wake?.();
  }
  return {
    get closed() { return closed; },
    push(item: Delivery, size: number) {
      if (closed) return;
      if (pending.length >= maxItems || bytes + size > maxBytes) { close(); return; }
      pending.push({ item, size });
      bytes += size;
      wake?.();
    },
    async close() { close(); },
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        const head = pending.shift();
        if (!head) { await new Promise<void>(resolve => { wake = resolve; }); wake = undefined; continue; }
        bytes -= head.size;
        yield head.item;
      }
    },
  } satisfies Subscription & { closed: boolean; push(item: Delivery, size: number): void };
}

export class Fanout {
  private groups = new Map<string, Set<ReturnType<typeof mailbox>>>();
  join(scope: string, onLeave: () => void) {
    const group = this.groups.get(scope) ?? new Set<ReturnType<typeof mailbox>>();
    this.groups.set(scope, group);
    const box = mailbox(() => {
      group.delete(box);
      if (!group.size) this.groups.delete(scope);
      onLeave();
    });
    group.add(box);
    return box;
  }
  send(scope: string, item: Delivery, size: number) {
    for (const box of this.groups.get(scope) ?? []) box.push(item, size);
  }
  close() {
    for (const group of this.groups.values()) for (const box of group) void box.close();
  }
}
