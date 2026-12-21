import test from "node:test";
import assert from "node:assert/strict";
import { nativeBroker, throughput } from "../dsh-agent-deploy/native/throughput.mjs";
import { prepareStreams } from "../dsh-agent-deploy/jetstream.mjs";

test("native NATS mode sends the same seeds only to authorized clients", () => {
  const secrets = { NATS_TOKEN: "private-local" };
  const native = { NATS_URL: "nats://a,nats://b,nats://c", NATS_TOKEN: "external",
    RUNTIME_WORKSPACE_SUMMARY_SECRET: "summary" };
  assert.equal(nativeBroker({}, secrets).NATS_URL, "nats://127.0.0.1:4222");
  assert.throws(() => nativeBroker({ NATS_URL: native.NATS_URL }, secrets));
  for (const name of ["chat", "run-control", "stream", "workspace", "runtime-dsh", "web"]) {
    const env = {};
    throughput(name, env, native, {}, secrets);
    if (name === "web") { assert.deepEqual(env, {}); continue; }
    const prefix = name === "workspace" ? "SUMMARY_" : name === "runtime-dsh" ? "SCHEDULER_" : "";
    assert.equal(env[prefix + "NATS_URL"], native.NATS_URL);
    assert.equal(env[prefix + "NATS_TOKEN"], native.NATS_TOKEN);
  }
});

test("P1 initialization preflights both streams and retains custom limits", async () => {
  const items = new Map();
  const streams = {
    async info(name) {
      if (!items.has(name)) throw Object.assign(new Error(), { code: 10059 });
      return { config: items.get(name) };
    },
    async add(config) { items.set(config.name, config); },
    async update(name, config) { items.set(name, config); },
  };
  await assert.rejects(prepareStreams({ streams }, "2"), /NATS_REPLICAS/);
  await prepareStreams({ streams });
  const requests = items.get("DSH_RUN_REQUESTS");
  requests.max_age = 60;
  await assert.rejects(prepareStreams({ streams }, "3"), /Unsafe/);
  assert.equal(items.get("DSH_EVENTS").num_replicas, 1);
  requests.max_age = 0;
  requests.max_bytes = 42;
  requests.subjects = ["agent.commands.run.requested.v1", "extra"];
  await prepareStreams({ streams });
  assert.equal(items.get(requests.name).max_bytes, 42);
  assert.deepEqual(items.get(requests.name).subjects, [...requests.subjects, "agent.commands.run.requested.v1.*"]);
  await prepareStreams({ streams });
});

test("P1 waits for an offline placement peer but never retries ambiguous writes", async () => {
  let attempts = 0;
  const config = new Map();
  const streams = {
    async info(name) {
      if (!config.has(name)) throw Object.assign(new Error(), { code: 10059 });
      return { config: config.get(name), state: { consumer_count: 0 },
        cluster: { leader: "a", replicas: [{current:true},{current:true}] } };
    },
    async add(value) { config.set(value.name, value); },
    async update(name, value) {
      if (++attempts === 1) throw new Error("no suitable peers for placement, peer offline");
      config.set(name, value);
    },
  };
  const manager = { streams, consumers: { list: () => [] } };
  await prepareStreams(manager, "1");
  await prepareStreams(manager, "3", 5000);
  assert.equal(attempts, 3);
  assert.equal(config.get("DSH_EVENTS").num_replicas, 3);
  config.get("DSH_EVENTS").num_replicas = 1;
  streams.update = async () => { attempts++; throw new Error("timeout"); };
  await assert.rejects(prepareStreams(manager, "3"), /timeout/);
  assert.equal(attempts, 4);
});
