import { jwtVerify } from "jose";
import { assertDistinctKeyrings, loadSecretKeyring, Principal } from "@dsh-agent/contracts";
import { WorkspaceError } from "./errors.js";

export interface Caller {
  actor: Principal;
  service: "dsh-agent-api" | "dsh-agent-chat";
}

export function serviceVerifier(secrets: { api: string; chat: string }) {
  assertDistinctKeyrings([secrets.api, secrets.chat]);
  const keyrings = {
    "dsh-agent-api": loadSecretKeyring(secrets.api),
    "dsh-agent-chat": loadSecretKeyring(secrets.chat),
  };
  return async (header?: string): Promise<Caller> => {
    if (header?.startsWith("Bearer ")) {
      for (const service of ["dsh-agent-api", "dsh-agent-chat"] as const) {
        try {
          const { payload } = await jwtVerify(header.slice(7), h => keyrings[service].verificationKey(h.kid), {
            algorithms: ["HS256"],
            issuer: service,
            audience: "dsh-agent-workspace",
            requiredClaims: ["exp", "iat"],
            maxTokenAge: "60s",
          });
          return { actor: Principal.parse(payload.actor), service };
        } catch {
          // 继续检查另一独立签发者；不从未经验证的载荷授予权限。
        }
      }
    }
    throw new WorkspaceError(401, "UNAUTHENTICATED");
  };
}
