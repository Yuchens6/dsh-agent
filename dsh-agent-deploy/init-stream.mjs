import { connect } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { brokerOptions } from "@dsh-agent/contracts";
import { prepareStreams } from "./jetstream.mjs";

const nc = await connect(brokerOptions(process.env.NATS_URL ?? "", process.env.NATS_TOKEN));
try {
  await prepareStreams(await jetstreamManager(nc), process.env.NATS_REPLICAS);
} finally {
  await nc.close();
}
