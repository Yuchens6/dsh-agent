import type { FastifyReply } from "fastify";
import { once } from "node:events";
import { PublicEvent, type Principal } from "@dsh-agent/contracts";
import type { Subscription } from "./source.js";

export async function serveConnection(reply: FastifyReply, subscription: Subscription, actor: Principal, sessionId: string,
  after: number | undefined, connectionId: string, expired: () => boolean, controller: AbortController, close: () => void,
  options: { heartbeatMs?: number; slowConsumerMs?: number }) {
  const req = reply.request;
  const closed = () => controller.signal.aborted;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  controller.signal.addEventListener("abort", () => { clearInterval(heartbeat); }, { once: true });
  reply.hijack();
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store",
    "x-stream-id": connectionId, "connection": "keep-alive", "x-accel-buffering": "no", "x-request-id": req.id,
  });
  reply.raw.write("retry: 3000\n\n");
  heartbeat = setInterval(() => {
    if (!reply.raw.writableNeedDrain && !closed()) reply.raw.write(": heartbeat\n\n");
  }, options.heartbeatMs ?? 20_000);
  let last = after ?? 0;
  try {
    for await (const item of subscription) {
      if (closed() || expired()) break;
      const parsed = PublicEvent.safeParse(item.event);
      if (!parsed.success) continue;
      if (item.transient ? !["run.output.preview.v2", "workspace.summary.changed.v1"].includes(parsed.data.eventType) :
        !Number.isSafeInteger(item.sequence) || item.sequence <= last) continue;
      const event = parsed.data;
      if (event.tenantId !== actor.tenantId || event.ownerUid !== actor.uid || event.sessionId !== sessionId) continue;
      if (!item.transient) last = item.sequence;
      const cursor = item.transient ? "" : "id: " + sessionId + ":" + item.sequence + "\n";
      const frame = cursor + "event: " + event.eventType +
        "\ndata: " + JSON.stringify(event) + "\n\n";
      if (!reply.raw.write(frame)) {
        await once(reply.raw, "drain", { signal: AbortSignal.any([
          controller.signal, AbortSignal.timeout(options.slowConsumerMs ?? 5000),
        ]) });
      }
    }
  } catch {
    // 连接或代理故障：关闭连接，由客户端使用游标恢复。
  } finally { close(); }
}
