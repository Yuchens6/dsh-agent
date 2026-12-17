import { instrumentHttp, requestLogging } from "@dsh-agent/observability";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { connectionLifetime } from "./lifetime.js";
import { serveConnection } from "./connection.js";
import { z } from "zod";
import { ResourceId, type Principal } from "@dsh-agent/contracts";
import { CursorExpired, type EventSource, type Subscription } from "./source.js";

export function createStreamApp(options: {
  authenticate: (header?: string) => Promise<{ actor: Principal; expiresAt: number }>;
  verifyCapability: (token: string, actor: Principal, sessionId: string) => Promise<number>;
  source: EventSource; ready?: () => Promise<void>; heartbeatMs?: number;
  maxConnections?: number; slowConsumerMs?: number; logger?: boolean;
}) {
  const app = Fastify({ logController: requestLogging(), genReqId: () => randomUUID(), logger: options.logger ?
    { redact: ["req.headers.authorization", "req.headers.x-session-capability", "req.headers.cookie"] } : false });
  instrumentHttp(app, "dsh-agent-stream");
  const active = new Set<() => void>();
  app.addHook("preClose", async () => { for (const close of active) close(); });
  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health/ready", async (_req, reply) => {
    try { await options.ready?.(); return { status: "ok" }; }
    catch { return reply.code(503).send({ status: "unavailable" }); }
  });
  const connections = new Map<string, ReturnType<typeof connectionLifetime>>();
  async function authenticate(req: import("fastify").FastifyRequest, sessionId: string) {
    const identity = await options.authenticate(req.headers.authorization);
    const capability = req.headers["x-session-capability"];
    if (typeof capability !== "string") throw new Error();
    const cap = await options.verifyCapability(capability, identity.actor, sessionId);
    const expiresAt = Math.min(identity.expiresAt, cap);
    if (!Number.isFinite(expiresAt) || expiresAt * 1000 <= Date.now()) throw new Error();
    return { actor: identity.actor, expiresAt };
  }
  app.post("/events/v1/sessions/:sessionId/renew", async (req, reply) => {
    try {
      const session = ResourceId.parse((req.params as { sessionId: string }).sessionId);
      const id = ResourceId.parse(req.headers["x-stream-id"]);
      const { actor, expiresAt } = await authenticate(req, session);
      if (connections.get(id)?.renew(actor, session, expiresAt)) return { expiresAt };
    } catch { /* Never expose whether another user's connection exists. */ }
    return reply.code(401).send({ error: { code: "UNAUTHENTICATED" } });
  });
  app.get("/events/v1/sessions/:sessionId", async (req, reply) => {
    const error = (status: number, code: string) =>
      reply.code(status).send({ error: { code, message: code, requestId: req.id } });
    let sessionId: string;
    let after: number | undefined;
    try {
      sessionId = ResourceId.parse((req.params as { sessionId: string }).sessionId);
      z.object({}).strict().parse(req.query);
      const cursor = req.headers["last-event-id"];
      if (cursor !== undefined) {
        if (typeof cursor !== "string") throw new Error();
        const [scope, sequence, ...extra] = cursor.split(":");
        if (scope !== sessionId || extra.length || !/^[1-9][0-9]*$/.test(sequence ?? "")) throw new Error();
        after = Number(sequence);
        if (!Number.isSafeInteger(after)) throw new Error();
      }
    } catch { return error(400, "INVALID_REQUEST"); }
    let actor: Principal, expiresAt: number;
    try {
      ({ actor, expiresAt } = await authenticate(req, sessionId));
    } catch { return error(401, "UNAUTHENTICATED"); }
    if (active.size >= (options.maxConnections ?? 1000)) return error(429, "TOO_MANY_CONNECTIONS");
    // 在异步打开消费者前预留容量，避免并发请求穿透连接限制。
    let subscription: Subscription | undefined;
    let closed = false;
    const controller = new AbortController(), connectionId = randomUUID();
    const close = () => {
      if (closed) return;
      closed = true;
      controller.abort();
      connections.get(connectionId)?.stop();
      connections.delete(connectionId);
      active.delete(close);
      void subscription?.close().catch(() => undefined);
      if (!reply.raw.writableEnded) reply.raw.end();
    };
    active.add(close);
    req.raw.once("aborted", close);
    reply.raw.once("close", close);
    try { subscription = await options.source.open(actor, sessionId, after, req.headers["x-dsh-live"] === "1"); }
    catch (err) {
      active.delete(close);
      req.raw.off("aborted", close); reply.raw.off("close", close);
      return error(err instanceof CursorExpired ? 409 : 503,
        err instanceof CursorExpired ? "CURSOR_EXPIRED" : "DEPENDENCY_UNAVAILABLE");
    }
    if (closed) { await subscription.close(); return; }
    if (expiresAt * 1000 <= Date.now()) {
      await subscription.close();
      active.delete(close);
      req.raw.off("aborted", close); reply.raw.off("close", close);
      return error(401, "UNAUTHENTICATED");
    }
    const lifetime = connectionLifetime(actor, sessionId, expiresAt, close);
    connections.set(connectionId, lifetime);
    await serveConnection(reply, subscription, actor, sessionId, after, connectionId, lifetime.expired, controller, close, options);
  });
  return app;
}
