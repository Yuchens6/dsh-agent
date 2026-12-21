import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { connect } from "@nats-io/transport-node";
import type { TestContext } from "node:test";

export async function isolatedBroker(t: TestContext) {
  const portServer = createServer();
  portServer.listen(0, "127.0.0.1"); await once(portServer, "listening");
  const port = (portServer.address() as { port: number }).port;
  await new Promise<void>(resolve => portServer.close(() => resolve()));
  const directory = await mkdtemp(join(tmpdir(), "dsh-nats-test-"));
  const server = spawn(process.env.NATS_SERVER_BIN!, ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", directory],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  server.stderr.on("data", chunk => { output += chunk; });
  server.stdout.resume();
  t.after(async () => {
    if (server.exitCode === null) {
      const exited = once(server, "exit"); server.kill(); await exited;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (output.includes("Server is ready")) { clearInterval(timer); clearTimeout(deadline); resolve(); }
    }, 20);
    const deadline = setTimeout(() => { clearInterval(timer); reject(new Error(output || "NATS did not start")); }, 5000);
    server.once("error", error => { clearInterval(timer); clearTimeout(deadline); reject(error); });
  });
  const nc = await connect({ servers: "nats://127.0.0.1:" + port });
  t.after(() => nc.close());
  const initialize = () => promisify(execFile)(process.execPath,
    [fileURLToPath(new URL("../dsh-agent-deploy/init-stream.mjs", import.meta.url))],
    { env: { ...process.env, NATS_URL: "nats://127.0.0.1:" + port, NATS_TOKEN: "" },
      timeout: 5000, windowsHide: true });
  await initialize();
  return { nc, port, initialize };
}
