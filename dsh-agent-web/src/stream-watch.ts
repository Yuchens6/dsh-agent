type Group = { tabs: Set<AbortController>; bucket: Set<string>; checking?: Promise<void> };

// Spread checks over 15 ticks. A stalled database batch cannot delay every
// subsequent group. SessionReader coalesces each tick into bounded queries.
export function streamWatch(valid: (hash: string) => Promise<boolean>, intervalMs = 15000) {
  const groups = new Map<string, Group>();
  const buckets = Array.from({ length: 15 }, () => new Set<string>());
  let tick = 0, next = 0, stopped = false;
  function cancel(hash: string) {
    const group = groups.get(hash);
    if (group) for (const controller of group.tabs) controller.abort();
  }
  function check(hash: string, group: Group) {
    if (group.checking) return;
    group.checking = valid(hash).catch(() => false).then(allowed => {
      if (!allowed && groups.get(hash) === group) cancel(hash);
    }).finally(() => { group.checking = undefined; });
  }
  const timer = setInterval(() => {
    for (const hash of buckets[tick]!) check(hash, groups.get(hash)!);
    tick = (tick+1) % buckets.length;
  }, Math.max(1, Math.floor(intervalMs / buckets.length)));
  timer.unref();

  function watch(hash: string, controller: AbortController) {
    if (stopped || controller.signal.aborted) { controller.abort(); return () => {}; }
    let group = groups.get(hash);
    if (!group) {
      const bucket = buckets[next]!;
      next = (next+1) % buckets.length;
      group = { tabs: new Set(), bucket };
      groups.set(hash, group);
      bucket.add(hash);
      // Close the race between authenticating and registering the first tab.
      check(hash, group);
    }
    group.tabs.add(controller);
    const cleanup = () => {
      controller.signal.removeEventListener("abort", cleanup);
      group.tabs.delete(controller);
      if (!group.tabs.size && groups.get(hash) === group) {
        groups.delete(hash);
        group.bucket.delete(hash);
      }
    };
    controller.signal.addEventListener("abort", cleanup, { once: true });
    return cleanup;
  }
  return {
    watch, cancel,
    async close() {
      stopped = true;
      clearInterval(timer);
      const checks = [...groups.values()].map(group => group.checking);
      for (const hash of groups.keys()) cancel(hash);
      await Promise.all(checks);
    },
  };
}
