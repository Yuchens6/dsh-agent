import { parseFrames } from "./model.mjs";

// Reauthorize the same connection. The server always enforces the original
// expiry if a renewal is lost or the browser has gone to sleep.
export async function readEvents({ sessionId, api, csrf, signal, cursor, connected, deliver }) {
  const path = "/events/v1/sessions/" + sessionId, capabilityPath = "/sessions/" + sessionId + "/subscription";
  const local = new AbortController();
  const stop = AbortSignal.any([signal, local.signal]);
  const capability = await api(capabilityPath, "POST");
  stop.throwIfAborted();
  const response = await fetch(path, { credentials: "same-origin", headers: {
    "x-session-capability": capability.token, "x-dsh-live": "1",
    ...(cursor ? { "last-event-id": cursor } : {}),
  }, signal: stop });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error("事件连接失败"), { expired: response.status === 409 });
  }
  const id = response.headers.get("x-stream-id");
  let renewal;
  function schedule() {
    renewal = setTimeout(async () => {
      try {
        const next = await api(capabilityPath, "POST");
        stop.throwIfAborted();
        const result = await fetch(path + "/renew", { method: "POST", credentials: "same-origin",
          headers: { "x-stream-id": id, "x-session-capability": next.token, "x-csrf-token": csrf() }, signal: stop });
        await result.body?.cancel();
        if (!result.ok) throw new Error("续订失败");
        if (!stop.aborted) schedule();
      } catch { local.abort(); }
    }, 39000 + Math.random() * 5000);
  }
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = "";
  try {
    if (id) schedule();
    connected();
    while (!stop.aborted) {
      const part = await reader.read();
      if (part.done || stop.aborted) break;
      const parsed = parseFrames(buffer + decoder.decode(part.value, { stream: true }));
      buffer = parsed.buffer;
      if (buffer.length > 1024 * 1024) throw new Error("事件帧超出限制");
      for (const frame of parsed.frames) if (!deliver(frame)) return;
    }
  } finally {
    clearTimeout(renewal);
    local.abort();
    await reader.cancel().catch(() => {});
  }
}
