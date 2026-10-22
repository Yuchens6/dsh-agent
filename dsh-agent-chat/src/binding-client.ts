import { observedFetch as fetch } from "@dsh-agent/observability";
import { SignJWT } from "jose";
import { z } from "zod";
import { AgentDefinition, Workspace, ResourceId, DefinitionReference, type Principal, type SessionBinding } from "@dsh-agent/contracts";
import { ChatError } from "./repository.js";
export function bindingResolver(config: {
  workspaceUrl: string; workspaceSecret: string; catalogUrl: string; catalogSecret: string;
}): (actor: Principal, definition?: DefinitionReference, workspaceId?: string) => Promise<SessionBinding> {
  if (Buffer.byteLength(config.workspaceSecret) < 32 || Buffer.byteLength(config.catalogSecret) < 32 ||
    config.workspaceSecret === config.catalogSecret) throw new Error("Distinct service secrets required");
  async function call<T>(actor: Principal, url: string, secret: string, audience: string,
    method: string, path: string, schema: z.ZodType<T>) {
    const token = await new SignJWT({ actor }).setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer("dsh-agent-chat").setAudience(audience).setIssuedAt().setExpirationTime("30s")
      .sign(new TextEncoder().encode(secret));
    try {
      const response = await fetch(new URL("/internal/v1" + path, url), {
        method, headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 && path.startsWith("/definitions/") && path !== "/definitions/default") throw new ChatError(404, "NOT_FOUND");
        throw new Error();
      }
      return schema.parse(await response.json());
    } catch (error) { if (error instanceof ChatError) throw error; throw new ChatError(503, "DEPENDENCY_UNAVAILABLE"); }
  }
  return async (actor, selection, workspaceId) => {
    const definitionRef = selection === undefined ? undefined : DefinitionReference.parse(selection);
    const [workspace, definition] = await Promise.all([
      workspaceId ? Promise.resolve({ id: ResourceId.parse(workspaceId) }) : call(actor, config.workspaceUrl, config.workspaceSecret, "dsh-agent-workspace", "POST", "/workspaces/ensure", Workspace),
      call(actor, config.catalogUrl, config.catalogSecret, "dsh-agent-catalog", "GET", definitionRef ?
        `/definitions/${definitionRef.id}/versions/${definitionRef.version}` : "/definitions/default", AgentDefinition),
    ]);
    return { workspaceId: workspace.id, agentDefinitionId: definition.id, agentDefinitionVersion: definition.version };
  };
}

export function projectWorkspaceResolver(workspaceUrl: string, workspaceSecret: string) {
  return async (actor: Principal, projectId: string) => {
    const id = ResourceId.parse(projectId);
    const token = await new SignJWT({ actor }).setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer("dsh-agent-chat").setAudience("dsh-agent-workspace").setIssuedAt().setExpirationTime("30s").sign(new TextEncoder().encode(workspaceSecret));
    try {
      const response = await fetch(new URL(`/internal/v1/workspaces/projects/${id}/ensure`, workspaceUrl), {
        method: "POST", headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(3000) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(); }
      const bytes = await response.text(); if (Buffer.byteLength(bytes) > 16384) throw new Error();
      const workspace = Workspace.parse(JSON.parse(bytes)); if (workspace.projectId !== id) throw new Error();
      return workspace;
    } catch { throw new ChatError(503, "DEPENDENCY_UNAVAILABLE"); }
  };
}
