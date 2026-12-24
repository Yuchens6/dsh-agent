import { instrumentHttp, requestLogging } from "@dsh-agent/observability";
import { observedFetch as fetch } from "@dsh-agent/observability";
import Fastify from "fastify";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { registerAuth, type AuthConfig } from "./auth.js";
import { MODEL_OUTPUT_MAX_JSON_BYTES, MODEL_OUTPUT_MAX_CHARS } from "@dsh-agent/contracts";
import { previewShard, UPLOAD_JSON_MAX_BYTES } from "@dsh-agent/contracts";

export function createWebApp(config: AuthConfig & { apiUrl: string; streamUrl: string; streamNodes?: string[] }) {
  const publicUrl = new URL(config.publicOrigin);
  for (const value of [config.apiUrl, config.streamUrl, ...(config.streamNodes ?? []), config.issuer, config.publicOrigin]) {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Invalid configured origin");
  }
  const app = Fastify({ logController: requestLogging(), bodyLimit: 512 * 1024, logger: false, forceCloseConnections: "idle" });
  instrumentHttp(app, "dsh-agent-web", { trustParent: false });
  // Node's HTTP idle reaper may miss speculative TCP connections with no request yet.
  // Drain established requests normally; close only sockets that never entered a handler.
  const preconnections = new Set<import("node:net").Socket>(); let draining = false;
  app.server.on("connection", socket => {
    if (draining) { socket.destroy(); return; }
    preconnections.add(socket); socket.once("close", () => preconnections.delete(socket));
  });
  app.server.prependListener("request", request => preconnections.delete(request.socket));
  app.addHook("preClose", async () => { draining = true; for (const socket of preconnections) socket.destroy(); preconnections.clear(); });
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, body));
  app.addHook("onRequest", async (req, reply) => {
    const host = req.headers.host;
    // Localhost preview also permits the equivalent IPv4 probe address; no arbitrary Host forwarding.
    const hosts = new Set([publicUrl.host, ...(publicUrl.hostname === "localhost" ? [`127.0.0.1:${publicUrl.port}`] : [])]);
    if (!host || !hosts.has(host)) return reply.code(421).send({ error: { code: "INVALID_HOST" } });
    if (req.headers.origin && req.headers.origin !== publicUrl.origin) return reply.code(403).send({ error: { code: "FORBIDDEN" } });
    if (req.headers["sec-fetch-site"] === "cross-site" && /^\/(auth|api|events)\//.test(req.url))
      return reply.code(403).send({ error: { code: "FORBIDDEN" } });
  });
  app.addHook("onSend", async (_req, reply) => {
    reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff").header("referrer-policy", "no-referrer")
      .header("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  });
  const auth = registerAuth(app, config);
  app.setErrorHandler((err, _req, reply) => auth.isAuthError(err)
    ? reply.code(err.status).send({ error: { code: err.code } })
    : reply.code(503).send({ error: { code: "DEPENDENCY_UNAVAILABLE" } }));
  app.get("/health/ready", async () => { await config.sessions.ready(); return { status: "ok" }; });
  app.get("/config", async () => ({ issuer: config.issuer, clientId: config.clientId, emailClientId: config.emailClientId, redirectUri: publicUrl.origin + "/callback", maxMessageCharacters: MODEL_OUTPUT_MAX_CHARS, projectsEnabled: true }));
  const assets = { "/": ["index.html", "text/html"],
    "/objects.mjs": ["objects.mjs","text/javascript"],
    "/object-editor.mjs": ["object-editor.mjs","text/javascript"],
    "/application.mjs": ["application.mjs","text/javascript"],
    "/application.css": ["application.css","text/css"],
    "/teaching-approvals.mjs":["teaching-approvals.mjs","text/javascript"],
    "/teaching-review.mjs":["teaching-review.mjs","text/javascript"],
    "/teaching-library.mjs":["teaching-library.mjs","text/javascript"],
    "/teaching-map.mjs":["teaching-map.mjs","text/javascript"],
    "/teaching-cards.mjs":["teaching-cards.mjs","text/javascript"],
    "/teaching.css":["teaching.css","text/css"],
    "/teaching.mjs": ["teaching.mjs", "text/javascript"],
    "/memory.mjs": ["memory.mjs", "text/javascript"],
    "/conversation.mjs": ["conversation.mjs", "text/javascript"],
    "/event-channel.mjs": ["event-channel.mjs", "text/javascript"],
    "/watch-run.mjs": ["watch-run.mjs", "text/javascript"],
    "/run-stream.mjs": ["run-stream.mjs", "text/javascript"],
    "/projects.mjs": ["projects.mjs", "text/javascript"],
    "/file-changes.mjs": ["file-changes.mjs", "text/javascript"],
    "/file-tree.mjs": ["file-tree.mjs", "text/javascript"],
    "/file-tree.css": ["file-tree.css", "text/css"],
    "/downloads.mjs": ["downloads.mjs", "text/javascript"],
    "/attachments.mjs": ["attachments.mjs", "text/javascript"],
    "/skill-calls.mjs": ["skill-calls.mjs", "text/javascript"],
    "/file-changes.css": ["file-changes.css", "text/css"],
    "/projects.css": ["projects.css", "text/css"],
    "/skills.mjs": ["skills.mjs", "text/javascript"],
    "/skills.css": ["skills.css", "text/css"],
    "/app.mjs": ["app.mjs", "text/javascript"], "/model.mjs": ["model.mjs", "text/javascript"], "/style.css": ["style.css", "text/css"] };
  for (const [path, [file, type]] of Object.entries(assets)) app.get(path, async (_req, reply) =>
    reply.type(type! + "; charset=utf-8").send(await readFile(new URL("../public/" + file, import.meta.url))));

  app.route({ method: ["GET", "POST", "PUT", "PATCH", "DELETE"], url: "/api/v1/*", bodyLimit: MODEL_OUTPUT_MAX_JSON_BYTES, handler: proxy(config.apiUrl, false) });
  app.post("/api/v1/attachments",{bodyLimit:UPLOAD_JSON_MAX_BYTES},proxy(config.apiUrl,false));
  app.put("/api/v1/workspaces/:workspaceId/file",{bodyLimit:UPLOAD_JSON_MAX_BYTES},proxy(config.apiUrl,false));
  const streamNodes = config.streamNodes?.length ? config.streamNodes : [config.streamUrl];
  if (streamNodes.length > 64) throw new Error("STREAM_URLS exceeds 64 logical shards");
  const streamProxy = (events: boolean) => {
    const proxies = streamNodes.map(node => proxy(node, events));
    return (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
      const shard = previewShard((req.params as { id: string }).id);
      return proxies[shard % proxies.length]!(req, reply);
    };
  };
  app.get("/events/v1/sessions/:id", streamProxy(true));
  app.post("/events/v1/sessions/:id/renew", streamProxy(false));
  function proxy(origin: string, events: boolean) {
    return async (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
      const controller = new AbortController();
      reply.raw.once("close", () => controller.abort());
      const headers: Record<string, string> = { authorization: "Bearer " + await auth.access(req, reply) };
      if (events) { const cleanup = auth.watch(req, controller); reply.raw.once("close", cleanup); }
      for (const name of ["content-type", "idempotency-key", "x-session-capability", "last-event-id", "x-dsh-live", "x-stream-id"]) {
        const value = req.headers[name]; if (typeof value === "string") headers[name] = value;
      }
      const upstream = await fetch(origin + req.raw.url, {
        method: req.method, headers, redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(events ? 915000 : 30000)]),
        ...(req.body === undefined ? {} : { body: typeof req.body === "string" ? req.body : JSON.stringify(req.body) }),
      });
      reply.code(upstream.status);
      for (const name of ["content-type", "content-disposition", "retry-after", "x-request-id", "x-stream-id"]) {
        const value = upstream.headers.get(name); if (value) reply.header(name, value);
      }
      if (events) reply.header("x-accel-buffering", "no");
      return upstream.body ? reply.send(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream)) : reply.send();
    };
  }
  return app;
}
