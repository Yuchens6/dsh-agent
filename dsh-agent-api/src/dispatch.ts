// The API admission limit bounds the entire queue. Reuse its existing
// request deadline and keep one FIFO per downstream client.
export function dispatchLimit(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error("Invalid dispatch capacity");
  let active = 0;
  const waiting = new Set<() => void>();
  async function enter(signal: AbortSignal) {
    signal.throwIfAborted();
    if (active < limit) { active++; return; }
    await new Promise<void>((resolve, reject) => {
      const abort = () => { waiting.delete(start); reject(signal.reason); };
      const start = () => {
        waiting.delete(start);
        signal.removeEventListener("abort", abort);
        resolve();
      };
      waiting.add(start);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  return async function dispatch<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> {
    await enter(signal);
    try {
      signal.throwIfAborted();
      return await send();
    } finally {
      const next = waiting.values().next().value;
      if (next) next();
      else active--;
    }
  };
}
