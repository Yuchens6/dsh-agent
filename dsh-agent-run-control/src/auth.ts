import { jwtVerify } from "jose";
import {
  Principal,
  IdentityId,
  assertDistinctKeyrings,
  loadSecretKeyring,
  type SecretKeyring,
} from "@dsh-agent/contracts";
import { RunError } from "./repository.js";

export function authenticators(apiSecret: string, workerSecret: string, capacitySecret?: string, chatSecret?: string) {
  assertDistinctKeyrings([apiSecret, workerSecret, ...(capacitySecret ? [capacitySecret] : []), ...(chatSecret ? [chatSecret] : [])]);
  const apiKeyring = loadSecretKeyring(apiSecret);
  const workerKeyring = loadSecretKeyring(workerSecret);
  const chatKeyring = chatSecret ? loadSecretKeyring(chatSecret) : undefined;
  const capacityKeyring = capacitySecret ? loadSecretKeyring(capacitySecret) : undefined;

  async function verify(header: string | undefined, keyring: SecretKeyring, issuer: string) {
    if (!header?.startsWith("Bearer ")) throw new Error();
    return (
      await jwtVerify(header.slice(7), protectedHeader => keyring.verificationKey(protectedHeader.kid), {
        algorithms: ["HS256"],
        issuer,
        audience: "dsh-agent-run-control",
        requiredClaims: ["exp", "iat"],
        maxTokenAge: "60s",
      })
    ).payload;
  }

  return {
    async chat(header?: string): Promise<Principal> {
      try {
        if (!chatKeyring) throw new Error();
        return Principal.parse((await verify(header, chatKeyring, "dsh-agent-chat")).actor);
      } catch {
        throw new RunError(401, "UNAUTHENTICATED");
      }
    },
    async api(header?: string): Promise<Principal> {
      try {
        return Principal.parse((await verify(header, apiKeyring, "dsh-agent-api")).actor);
      } catch {
        throw new RunError(401, "UNAUTHENTICATED");
      }
    },
    async worker(header?: string): Promise<string> {
      try {
        return IdentityId.parse((await verify(header, workerKeyring, "dsh-agent-runtime-dsh")).sub);
      } catch {
        throw new RunError(401, "UNAUTHENTICATED");
      }
    },
    ...(capacityKeyring
      ? {
          async capacity(header?: string): Promise<void> {
            try {
              await verify(header, capacityKeyring, "dsh-agent-chat");
            } catch {
              throw new RunError(401, "UNAUTHENTICATED");
            }
          },
        }
      : {}),
  };
}
