import { brokerOptions, streamPartition } from "@dsh-agent/contracts";
import { z } from "zod";
import { connect } from "@nats-io/transport-node";
import { createStreamApp } from "./app.js";
import { remoteIdentityVerifier, capabilityVerifier } from "./auth.js";
import { sharedSource } from "./shared-source.js";
import { previewCache } from "@dsh-agent/database";
const env = z.object({
  IAM_ISSUER: z.string().url(), IAM_JWKS_URL: z.string().url(),
  IAM_AUDIENCE: z.string().default("agent-platform"), CHAT_CAPABILITY_SECRET: z.string().min(32),
  STREAM_NODE_COUNT: z.coerce.number().int().min(1).max(64).default(1),
  STREAM_NODE_INDEX: z.coerce.number().int().min(0).max(63).default(0),
  STREAM_MAX_CONNECTIONS: z.coerce.number().int().min(1).max(100000).default(1000),
  NATS_URL: z.string().min(1), NATS_TOKEN: z.string().min(1),
  PORT: z.coerce.number().int().default(8080),
  HOST: z.enum(["127.0.0.1", "0.0.0.0"]).default("0.0.0.0"),
}).parse(process.env);
const nc = await connect(brokerOptions(env.NATS_URL, env.NATS_TOKEN));
const checkpoints = previewCache();
const events = await sharedSource(nc, checkpoints, "DSH_EVENTS", streamPartition(env.STREAM_NODE_INDEX, env.STREAM_NODE_COUNT));
const app = createStreamApp({
  authenticate: remoteIdentityVerifier(env.IAM_ISSUER, env.IAM_AUDIENCE, env.IAM_JWKS_URL),
  verifyCapability: capabilityVerifier(env.CHAT_CAPABILITY_SECRET),
  source: events.source, maxConnections: env.STREAM_MAX_CONNECTIONS, logger: true,
  ready: async () => { if (!events.ready() || nc.isClosed()) throw new Error(); await nc.flush(); },
});
await app.listen({ host: env.HOST, port: env.PORT });
let stopping = false;
async function stop() {
  if (stopping) return; stopping = true;
  await app.close(); await events.close(); checkpoints?.close(); await nc.drain();
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
