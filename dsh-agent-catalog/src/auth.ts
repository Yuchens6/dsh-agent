import { jwtVerify } from "jose";
import { assertDistinctKeyrings, loadSecretKeyring, Principal, type SecretKeyring } from "@dsh-agent/contracts";
import { CatalogError } from "./repository.js";

export function serviceVerifier(
  secrets: { api: string; chat: string; runControl?: string },
  allowedIssuers?: string[],
) {
  const entries = [
    ["dsh-agent-api", secrets.api],
    ["dsh-agent-chat", secrets.chat],
    ...(secrets.runControl === undefined ? [] : [["dsh-agent-run-control", secrets.runControl]]),
  ] as Array<[string, string]>;
  assertDistinctKeyrings(entries.map(([, secret]) => secret));
  const keyrings: Array<[string, SecretKeyring]> = entries.map(([issuer, secret]) => [
    issuer,
    loadSecretKeyring(secret),
  ]);

  return async (header?: string): Promise<Principal> => {
    if (header?.startsWith("Bearer ")) {
      for (const [issuer, keyring] of keyrings) {
        if (allowedIssuers && !allowedIssuers.includes(issuer)) continue;
        try {
          const { payload } = await jwtVerify(header.slice(7), h => keyring.verificationKey(h.kid), {
            algorithms: ["HS256"],
            issuer,
            audience: "dsh-agent-catalog",
            requiredClaims: ["exp", "iat"],
            maxTokenAge: "60s",
          });
          return Principal.parse(payload.actor);
        } catch {
          // 不同调用服务使用独立凭据。
        }
      }
    }
    throw new CatalogError(401, "UNAUTHENTICATED");
  };
}
