import { instrumentHttp, requestLogging } from "@dsh-agent/observability";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { IdentityId, type Principal } from "@dsh-agent/contracts";
import { CatalogError, type CatalogRepository } from "./repository.js";
import type { StudioRepository } from "./studio.js";
import type { SkillRepository } from "./skills.js";
export function createCatalogApp(options: {
  repository: CatalogRepository; authenticate: (header?: string) => Promise<Principal>;
  ready: () => Promise<void>; logger?: boolean;
  studio?: StudioRepository; authenticateStudio?: (header?: string) => Promise<Principal>;
  skills?: SkillRepository; authenticateSkills?: (header?: string) => Promise<Principal>;
  authenticateSkillExecution?: (header?: string) => Promise<Principal>;
}) {
  const app = Fastify({ logController: requestLogging(), bodyLimit: 512 * 1024, genReqId: () => randomUUID(),
    logger: options.logger ? { redact: ["req.headers.authorization", "req.headers.cookie"] } : false });
  instrumentHttp(app, "dsh-agent-catalog");
  app.setErrorHandler((err, req, reply) => {
    const status = err instanceof CatalogError ? err.status : err instanceof z.ZodError ? 400 :
      err instanceof Error && "statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : 500;
    const code = err instanceof CatalogError ? err.code : status < 500 ? "INVALID_REQUEST" : "INTERNAL_ERROR";
    reply.code(status).send({ error: { code, message: code, requestId: req.id } });
  });
  app.addHook("onSend", async (req, reply) => { reply.header("cache-control", "no-store").header("x-request-id", req.id); });
  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health/ready", async (_req, reply) => {
    try { await options.ready(); return { status: "ok" }; }
    catch { return reply.code(503).send({ status: "unavailable" }); }
  });
  app.register(async routes => {
    const actors = new WeakMap<object, Principal>();
    routes.addHook("onRequest", async req => { actors.set(req, await options.authenticate(req.headers.authorization)); });
    routes.get("/definitions", async req => options.repository.list(actors.get(req)!));
    let skillRequests = 0;
    const skillWork = async <T>(work: (skills: SkillRepository) => Promise<T>) => {
      if (!options.skills) throw new CatalogError(503, "DEPENDENCY_UNAVAILABLE");
      if (skillRequests >= 4) throw new CatalogError(429, "QUOTA_EXCEEDED");
      skillRequests++; try { return await work(options.skills); } finally { skillRequests--; }
    };
    const skillActor = async (header?: string) => {
      if (!options.authenticateSkills) throw new CatalogError(403, "FORBIDDEN");
      return options.authenticateSkills(header);
    };
    routes.get("/skills", async req => {
      z.object({}).strict().parse(req.query);
      const actor = await skillActor(req.headers.authorization);
      return options.skills ? options.skills.list(actor) : { enabled: false, items: [] };
    });
    routes.post("/skills", async req => {
      z.object({}).strict().parse(req.query); const actor = await skillActor(req.headers.authorization);
      return skillWork(repo => repo.publish(actor, req.body));
    });
    routes.patch("/skills/:id", async req => {
      z.object({}).strict().parse(req.query); const actor = await skillActor(req.headers.authorization);
      return skillWork(repo => repo.update(actor, IdentityId.parse((req.params as { id: string }).id), req.body));
    });
    routes.get("/skills/:id/versions/:version", async req => {
      z.object({}).strict().parse(req.query); const actor = await skillActor(req.headers.authorization);
      const params = z.object({ id: IdentityId, version: z.coerce.number().int().positive() }).parse(req.params);
      return skillWork(repo => repo.get(actor, params.id, params.version));
    });
    routes.delete("/skills/:id", async req => {
      z.object({}).strict().parse(req.query); const actor = await skillActor(req.headers.authorization);
      return skillWork(repo => repo.lifecycle(actor, IdentityId.parse((req.params as { id: string }).id), req.body, true));
    });
    routes.post("/skills/:id/restore", async req => {
      z.object({}).strict().parse(req.query); const actor = await skillActor(req.headers.authorization);
      return skillWork(repo => repo.lifecycle(actor, IdentityId.parse((req.params as { id: string }).id), req.body, false));
    });
    routes.get("/definitions/:id/versions/:version/skills", async req => {
      z.object({}).strict().parse(req.query);
      if (!options.authenticateSkillExecution) throw new CatalogError(403, "FORBIDDEN");
      const actor = await options.authenticateSkillExecution(req.headers.authorization);
      const params = z.object({ id: IdentityId, version: z.coerce.number().int().positive() }).parse(req.params);
      if (options.skills) return skillWork(repo => repo.resolve(actor, params.id, params.version));
      const definition = await options.repository.get(actor, params.id, params.version);
      if (definition.skillLibrary && definition.skillLibrary.mode !== "off") throw new CatalogError(503, "DEPENDENCY_UNAVAILABLE");
      return { items: [] };
    });
    routes.get("/studio", async req => options.studio ? options.studio.state(actors.get(req)!) : { enabled: false, canPublish: false, items: [] });
    routes.post("/studio/agents", async req => {
      if (!options.studio || !options.authenticateStudio) throw new CatalogError(403, "FORBIDDEN");
      const actor = await options.authenticateStudio(req.headers.authorization);
      return options.studio.publish(actor, req.body);
    });
    routes.get("/definitions/default", async req => options.repository.getDefault(actors.get(req)!));
    routes.get("/definitions/:id/versions/:version/upgrade", async req => {
      const params = z.object({ id: IdentityId, version: z.coerce.number().int().positive() }).parse(req.params);
      return options.repository.upgradeCandidate(actors.get(req)!, params.id, params.version);
    });
    routes.get("/definitions/:id/versions/:version", async req => {
      const params = z.object({ id: IdentityId, version: z.coerce.number().int().positive() }).parse(req.params);
      return options.repository.get(actors.get(req)!, params.id, params.version);
    });
  }, { prefix: "/internal/v1" });
  return app;
}
