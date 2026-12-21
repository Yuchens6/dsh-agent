// The benchmark owns a fresh password-protected cluster. Never accept a
// database URL here: the contention suite resets its test schemas.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { promisify } from "node:util";

const dialogue = process.argv[2] === "--dialogue";
if (dialogue && !process.env.NATS_SERVER_BIN) throw new Error("Set NATS_SERVER_BIN for dialogue tests");
const bin = process.env.PG_TEST_BIN;
if (!bin) throw new Error("Set PG_TEST_BIN to the PostgreSQL bin directory");
const run = promisify(execFile);
const options = { windowsHide: true, timeout: 60000 };
const parent = resolve(tmpdir());
const dir = await mkdtemp(join(parent, "dsh-p2a-"));
const data = join(dir, "data");
const pw = join(dir, "init.pw");
const secret = randomBytes(32).toString("hex");
const program = name => join(bin, name + (process.platform === "win32" ? ".exe" : ""));
// A Windows postmaster can inherit pg_ctl's stdio pipes after pg_ctl exits.
async function ctl(args) {
  const child = spawn(program("pg_ctl"), ["-D", data, "-w", ...args], { windowsHide: true, stdio: "ignore" });
  const [code] = await once(child, "exit");
  if (code !== 0) throw new Error("pg_ctl failed in temporary cluster " + dir);
}
let started = false;
try {
  await writeFile(pw, secret + "\n", { mode: 0o600 });
  await run(program("initdb"), ["-D", data, "-U", "bench", "--pwfile=" + pw,
    "--auth=scram-sha-256", "--locale=C", "-E", "UTF8"], options);
  await rm(pw);
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  await ctl(["-l", join(dir, "server.log"), "-o", "-h 127.0.0.1 -p " + port, "start"]);
  started = true;
  const env = { ...process.env, PG_INTEGRATION_DATABASE_URL: "postgres://bench:" + secret + "@127.0.0.1:" + port + "/postgres" };
  if (dialogue) {
    const child = spawn(process.execPath, ["--import", "tsx", "--test", "tests/p2d-dialogue.bench.ts"],
      { windowsHide: true, stdio: "inherit", env });
    const [code] = await once(child, "exit");
    if (code !== 0) process.exitCode = 1;
  } else {
    const result = await run(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=1",
      "tests/pg-contention.integration.test.ts", "tests/p2a-native.bench.ts"], { ...options, timeout: 120000, env });
    console.log(result.stdout);
  }
} catch (error) {
  console.error([error.message, error.stdout, error.stderr].join("\n").replaceAll(secret, "[redacted]"));
  process.exitCode = 1;
} finally {
  if (started) await ctl(["-m", "fast", "stop"]);
  if (dirname(dir) !== parent || !dir.startsWith(join(parent, "dsh-p2a-"))) throw new Error("Invalid test directory");
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
