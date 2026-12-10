import { jwtVerify, SignJWT } from "jose";
import { loadSecretKeyring, WorkspaceRunReference, type WorkspaceCapability } from "@dsh-agent/contracts";
import { RunError } from "./repository.js";

export function workspaceCapabilitySigner(secret: string) {
  const keyring = loadSecretKeyring(secret);
  return async (reference: WorkspaceRunReference, leaseExpiresAt: number): Promise<WorkspaceCapability> => {
    const data = WorkspaceRunReference.parse(reference);
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = Math.min(now + 30, leaseExpiresAt);
    if (expiresAt <= now) throw new RunError(409, "LEASE_LOST");
    const { kid, key } = keyring.signingKey();
    const token = await new SignJWT({ scope: "workspace:execute", reference: data })
      .setProtectedHeader({ alg: "HS256", typ: "JWT", kid })
      .setIssuer("dsh-agent-run-control")
      .setAudience("dsh-agent-workspace-execution")
      .setIssuedAt(now)
      .setExpirationTime(expiresAt)
      .sign(key);
    return { token, expiresAt };
  };
}

export function workspaceServiceVerifier(secret: string) {
  const keyring = loadSecretKeyring(secret);
  return async (header?: string) => {
    try {
      if (!header?.startsWith("Bearer ")) throw new Error();
      const { payload } = await jwtVerify(header.slice(7), h => keyring.verificationKey(h.kid), {
        algorithms: ["HS256"],
        issuer: "dsh-agent-workspace",
        audience: "dsh-agent-run-control-authorization",
        requiredClaims: ["exp", "iat"],
        maxTokenAge: "30s",
      });
      if (payload.scope !== "workspace:authorize") throw new Error();
    } catch {
      throw new RunError(401, "UNAUTHENTICATED");
    }
  };
}
