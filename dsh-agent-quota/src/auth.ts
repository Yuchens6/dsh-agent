import { jwtVerify } from "jose";
import { assertDistinctKeyrings, loadSecretKeyring, Principal, type SecretKeyring } from "@dsh-agent/contracts";
import { ServiceError } from "./repository.js";

export function authenticators(apiSecret: string, controlSecret: string) {
  assertDistinctKeyrings([apiSecret, controlSecret]);
  const apiKeyring = loadSecretKeyring(apiSecret);
  const controlKeyring = loadSecretKeyring(controlSecret);

  const verify = (keyring: SecretKeyring, issuer: string) => async (header?: string) => {
    try {
      if (!header?.startsWith("Bearer ")) throw new Error();
      return (
        await jwtVerify(header.slice(7), h => keyring.verificationKey(h.kid), {
          algorithms: ["HS256"],
          issuer,
          audience: "dsh-agent-quota",
          requiredClaims: ["exp", "iat"],
          maxTokenAge: "60s",
        })
      ).payload;
    } catch {
      throw new ServiceError(401, "UNAUTHENTICATED");
    }
  };

  return {
    api: async (header?: string) => {
      try {
        return Principal.parse((await verify(apiKeyring, "dsh-agent-api")(header)).actor);
      } catch {
        throw new ServiceError(401, "UNAUTHENTICATED");
      }
    },
    control: async (header?: string) => {
      await verify(controlKeyring, "dsh-agent-run-control")(header);
    },
  };
}
