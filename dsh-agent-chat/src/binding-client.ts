import { observedFetch as fetch } from "@dsh-agent/observability";
import { SignJWT } from "jose";
import { z } from "zod";
import {
  AgentDefinition,
  assertDistinctKeyrings,
  DefinitionReference,
  loadSecretKeyring,
  ResourceId,
  Workspace,
  type Principal,
  type SecretKeyring,
  type SessionBinding,
} from "@dsh-agent/contracts";
import { ChatError } from "./repository.js";

export function bindingResolver(config: {
  workspaceUrl: string;
  workspaceSecret: string;
  catalogUrl: string;
  catalogSecret: string;
}): (actor: Principal, definition?: DefinitionReference, workspaceId?: string) => Promise<SessionBinding> {
  assertDistinctKeyrings([config.workspaceSecret, config.catalogSecret]);
  const workspaceKeyring = loadSecretKeyring(config.workspaceSecret);
  const catalogKeyring = loadSecretKeyring(config.catalogSecret);

  async function call<T>(
    actor: Principal,
    url: string,
    keyring: SecretKeyring,
    audience: string,
    method: string,
    path: string,
    schema: z.ZodType<T>,
  ) {
    const { kid, key } = keyring.signingKey();
    const token = await new SignJWT({ actor })
      .setProtectedHeader({ alg: "HS256", typ: "JWT", kid })
      .setIssuer("dsh-agent-chat")
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("30s")
      .sign(key);
    try {
      const response = await fetch(new URL("/internal/v1" + path, url), {
        method,
        headers: { authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 && path.startsWith("/definitions/") && path !== "/definitions/default") {
          throw new ChatError(404, "NOT_FOUND");
        }
        throw new Error();
      }
      return schema.parse(await response.json());
    } catch (error) {
      if (error instanceof ChatError) throw error;
      throw new ChatError(503, "DEPENDENCY_UNAVAILABLE");
    }
  }

  return async (actor, selection, workspaceId) => {
    const definitionRef = selection === undefined ? undefined : DefinitionReference.parse(selection);
    const [workspace, definition] = await Promise.all([
      workspaceId
        ? Promise.resolve({ id: ResourceId.parse(workspaceId) })
        : call(actor, config.workspaceUrl, workspaceKeyring, "dsh-agent-workspace", "POST", "/workspaces/ensure", Workspace),
      call(
        actor,
        config.catalogUrl,
        catalogKeyring,
        "dsh-agent-catalog",
        "GET",
        definitionRef
          ? `/definitions/${definitionRef.id}/versions/${definitionRef.version}`
          : "/definitions/default",
        AgentDefinition,
      ),
    ]);
    return {
      workspaceId: workspace.id,
      agentDefinitionId: definition.id,
      agentDefinitionVersion: definition.version,
    };
  };
}

export function projectWorkspaceResolver(workspaceUrl: string, workspaceSecret: string) {
  const workspaceKeyring = loadSecretKeyring(workspaceSecret);
  return async (actor: Principal, projectId: string) => {
    const id = ResourceId.parse(projectId);
    const { kid, key } = workspaceKeyring.signingKey();
    const token = await new SignJWT({ actor })
      .setProtectedHeader({ alg: "HS256", typ: "JWT", kid })
      .setIssuer("dsh-agent-chat")
      .setAudience("dsh-agent-workspace")
      .setIssuedAt()
      .setExpirationTime("30s")
      .sign(key);
    try {
      const response = await fetch(new URL(`/internal/v1/workspaces/projects/${id}/ensure`, workspaceUrl), {
        method: "POST",
        headers: { authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error();
      }
      const bytes = await response.text();
      if (Buffer.byteLength(bytes) > 16384) throw new Error();
      const workspace = Workspace.parse(JSON.parse(bytes));
      if (workspace.projectId !== id) throw new Error();
      return workspace;
    } catch {
      throw new ChatError(503, "DEPENDENCY_UNAVAILABLE");
    }
  };
}
