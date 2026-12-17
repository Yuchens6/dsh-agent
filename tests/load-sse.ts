// Loopback-only load fixture: exercise HTTP/SSE and per-session fanout.
// No configured service, broker, database or provider is contacted.
import { randomUUID } from "node:crypto";
import { get, type ClientRequest } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { createStreamApp } from "../dsh-agent-stream/src/app.js";
import { Fanout } from "../dsh-agent-stream/src/fanout.js";

const count = Number(process.argv[2] ?? 1000);
if (!Number.isInteger(count) || count < 1 || count > 10000) throw new Error("Expected 1..10000 clients");
const expiresAt = Math.ceil(Date.now()/1000) + 300;
const actor = { uid: "demo", tenantId: "demo", roles: ["user"] };
const hub = new Fanout();
const app = createStreamApp({
  maxConnections: count, authenticate: async () => ({ actor, expiresAt }),
  verifyCapability: async () => expiresAt,
  source: { async open(_, session) { return hub.join(session, () => {}); } },
});
const origin = await app.listen({ port: 0, host: "127.0.0.1" });
const sessions = Array.from({length: count}, () => randomUUID());
const requests: ClientRequest[] = [];
const seen = new Set<string>();
const timings: number[] = [];
let disconnected = 0, closing = false, sentAt = 0;
function open(session: string) {
  return new Promise<void>((resolve, reject) => {
    const req = get(origin + "/events/v1/sessions/" + session, {
      headers: { "x-session-capability": "test" }, agent: false,
    }, res => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error("HTTP " + res.statusCode)); return; }
      res.on("close", () => { if (!closing) disconnected++; });
      let buffer = "";
      res.setEncoding("utf8").on("data", data => {
        if (seen.has(session)) return;
        buffer += data;
        if (buffer.includes("id: " + session + ":1\n") && buffer.includes("event: conversation.created.v1\n") &&
            buffer.endsWith("\n\n")) {
          seen.add(session);
          timings.push(performance.now()-sentAt);
          buffer = "";
        }
      });
      resolve();
    });
    requests.push(req);
    req.on("error", reject);
    req.setTimeout(60000, () => req.destroy(new Error("client timeout")));
  });
}
try {
  const startedAt = performance.now();
  for (let i=0; i<count; i+=100) await Promise.all(sessions.slice(i,i+100).map(open));
  sentAt = performance.now();
  for (const sessionId of sessions) {
    const event = { eventId: randomUUID(), occurredAt: new Date().toISOString(), producer: "dsh-agent-chat",
      tenantId: actor.tenantId, ownerUid: actor.uid, sessionId, subjectId: sessionId, traceId: "trace",
      eventType: "conversation.created.v1", payload: { sessionId } };
    hub.send(sessionId, { sequence: 1, event }, 512);
  }
  while (seen.size < count && performance.now()-sentAt < 30000 && !disconnected) await pause(20);
  timings.sort((a,b) => a-b);
  console.log(JSON.stringify({ connected: count, received: seen.size, disconnected,
    connectMs: Math.round(sentAt-startedAt), burstP99Ms: Math.round(timings[Math.ceil(count*0.99)-1] ?? -1),
    rssMiB: Math.round(process.memoryUsage().rss / 1024**2) }));
  if (seen.size !== count || disconnected) throw new Error("Incomplete SSE delivery");
} finally {
  closing = true;
  for (const req of requests) req.destroy();
  hub.close();
  await app.close();
}
