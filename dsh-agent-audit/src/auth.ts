import { jwtVerify } from "jose";
import {
  assertDistinctKeyrings,
  loadSecretKeyring,
  Principal,
  type AuditProducer,
  type SecretKeyring,
} from "@dsh-agent/contracts";
import { ServiceError } from "./repository.js";

export function authenticators(
  apiSecret: string,
  controlSecret: string,
  additional?: { chat: string; workspace: string },
) {
  const producerEntries: Array<[AuditProducer, string]> = [
    ["dsh-agent-run-control", controlSecret],
    ...(additional
      ? ([
          ["dsh-agent-chat", additional.chat],
          ["dsh-agent-workspace", additional.workspace],
        ] as Array<[AuditProducer, string]>)
      : []),
  ];
  assertDistinctKeyrings([apiSecret, ...producerEntries.map(([, secret]) => secret)]);
  const apiKeyring = loadSecretKeyring(apiSecret);
  const producers: Array<[AuditProducer, SecretKeyring]> = producerEntries.map(([issuer, secret]) => [
    issuer,
    loadSecretKeyring(secret),
  ]);
  const controlKeyring = producers[0]![1];

  const verify = (keyring: SecretKeyring, issuer: string) => async (header?: string) => {
    try {
      if (!header?.startsWith("Bearer ")) throw new Error();
      return (
        await jwtVerify(header.slice(7), h => keyring.verificationKey(h.kid), {
          algorithms: ["HS256"],
          issuer,
          audience: "dsh-agent-audit",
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
    producer: async (header?: string): Promise<AuditProducer> => {
      for (const [issuer, keyring] of producers) {
        try {
          await verify(keyring, issuer)(header);
          return issuer;
        } catch {
          /* 尝试各自独立的生产者凭据，不信任正文声明。 */
        }
      }
      throw new ServiceError(401, "UNAUTHENTICATED");
    },
  };
}
