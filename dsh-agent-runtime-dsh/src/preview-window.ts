import type { WorkerPreview } from "@dsh-agent/contracts";

export type Chunk = Omit<WorkerPreview, "lease">;
// The sequence spans calls. Offsets restart per call and count UTF-16 code units.
export function previewWindow(now = Date.now) {
  let call = 0, offset = 0, sequence = 0, checkpointAt = 0, tail = "";
  return (nextCall: number, delta: string): Chunk => {
    if (call !== nextCall) {
      call = nextCall;
      offset = 0;
      tail = "";
    }
    const checkpoint = !offset || now() >= checkpointAt;
    tail = (tail + delta).slice(-16384);
    if (/^[\udc00-\udfff]/.test(tail)) tail = tail.slice(1);
    if (checkpoint) checkpointAt = now() + 1000;
    const text = checkpoint ? tail : delta;
    offset += delta.length;
    return { sequence: ++sequence, call, offset: offset - text.length, text, checkpoint };
  };
}
