import { jwtVerify, SignJWT } from "jose";
import { loadSecretKeyring, Principal } from "@dsh-agent/contracts";
import { ChatError } from "./repository.js";

export function serviceVerifier(apiSecret: string) {
  return verifyService(apiSecret, "dsh-agent-api");
}

export function executionVerifier(secret: string) {
  return verifyService(secret, "dsh-agent-run-control");
}

function verifyService(secret: string, issuer: string) {
  const keyring = loadSecretKeyring(secret);
  return async (header: string | undefined) => {
    try {
      if (!header?.startsWith("Bearer ")) throw new Error();
      const { payload } = await jwtVerify(header.slice(7), h => keyring.verificationKey(h.kid), {
        algorithms: ["HS256"],
        issuer,
        audience: "dsh-agent-chat",
        requiredClaims: ["exp", "iat"],
        maxTokenAge: "60s",
      });
      return Principal.parse(payload.actor);
    } catch {
      throw new ChatError(401, "UNAUTHENTICATED");
    }
  };
}

export function capabilitySigner(secret: string) {
  const keyring = loadSecretKeyring(secret);
  return async (actor: Principal, sessionId: string) => {
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    const { kid, key } = keyring.signingKey();
    const token = await new SignJWT({ tenantId: actor.tenantId, sessionId, scope: "session:subscribe" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT", kid })
      .setIssuer("dsh-agent-chat")
      .setAudience("dsh-agent-stream")
      .setSubject(actor.uid)
      .setIssuedAt()
      .setExpirationTime(expiresAt)
      .sign(key);
    return { token, expiresAt, endpoint: "/events/v1/sessions/" + sessionId };
  };
}
