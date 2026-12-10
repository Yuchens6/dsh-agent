import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT } from "jose";
import { assertDistinctKeyrings, loadSecretKeyring } from "@dsh-agent/contracts";
import { authenticators as runControlAuth } from "../dsh-agent-run-control/src/auth.js";
import { serviceVerifier as chatVerifier, capabilitySigner } from "../dsh-agent-chat/src/auth.js";
import { capabilityVerifier } from "../dsh-agent-stream/src/auth.js";
import { alice } from "./helpers.js";

const KEY_V1 = "rotation-key-v1-must-be-at-least-32-bytes-long";
const KEY_V2 = "rotation-key-v2-must-be-at-least-32-bytes-long";
const WORKER_V1 = "worker-key-v1-must-be-at-least-32-bytes-long!!";

test("内部 JWT 密钥环：三步零停机文件热轮换与严格 kid 验签", async t => {
  const prevReload = process.env.DSH_KEYRING_RELOAD_MS;
  process.env.DSH_KEYRING_RELOAD_MS = "0";
  t.after(() => {
    if (prevReload === undefined) delete process.env.DSH_KEYRING_RELOAD_MS;
    else process.env.DSH_KEYRING_RELOAD_MS = prevReload;
  });
  const dir = await mkdtemp(join(tmpdir(), "dsh-keyring-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const signerFile = join(dir, "signer.json");
  const verifierFile = join(dir, "verifier.json");

  // Initial state: both sides only have v1.
  await writeFile(signerFile, JSON.stringify({ activeKid: "v1", keys: { v1: KEY_V1 } }));
  await writeFile(verifierFile, JSON.stringify({ activeKid: "v1", keys: { v1: KEY_V1 } }));

  const signer = loadSecretKeyring(`file:${signerFile}`, 0);
  const verifier = runControlAuth(`file:${verifierFile}`, WORKER_V1);

  const issueToken = async () => {
    const { kid, key } = signer.signingKey();
    return new SignJWT({ actor: alice })
      .setProtectedHeader({ alg: "HS256", typ: "JWT", kid })
      .setIssuer("dsh-agent-api")
      .setAudience("dsh-agent-run-control")
      .setIssuedAt()
      .setExpirationTime("30s")
      .sign(key);
  };

  // Baseline: v1 token succeeds.
  const tokenV1 = await issueToken();
  assert.equal((await verifier.api("Bearer " + tokenV1)).uid, alice.uid);

  // Step 1: Add v2 to verifier (still accepting v1).
  await writeFile(verifierFile, JSON.stringify({ activeKid: "v1", keys: { v1: KEY_V1, v2: KEY_V2 } }));
  await utimes(verifierFile, new Date(), new Date(Date.now() + 2000));

  // Step 2: Switch signer activeKid to v2. Both old in-flight v1 and new v2 tokens succeed with zero downtime!
  await writeFile(signerFile, JSON.stringify({ activeKid: "v2", keys: { v1: KEY_V1, v2: KEY_V2 } }));
  await utimes(signerFile, new Date(), new Date(Date.now() + 2000));

  const tokenV2 = await issueToken();
  assert.equal((await verifier.api("Bearer " + tokenV1)).uid, alice.uid, "In-flight v1 token remains valid");
  assert.equal((await verifier.api("Bearer " + tokenV2)).uid, alice.uid, "New v2 token succeeds immediately");

  // Step 3: Remove retired v1 from verifier. v1 is now rejected, v2 continues working seamlessly.
  await writeFile(verifierFile, JSON.stringify({ activeKid: "v2", keys: { v2: KEY_V2 } }));
  await utimes(verifierFile, new Date(), new Date(Date.now() + 4000));

  await assert.rejects(verifier.api("Bearer " + tokenV1), /UNAUTHENTICATED/);
  assert.equal((await verifier.api("Bearer " + tokenV2)).uid, alice.uid);

  // Missing kid header must be rejected on a rotated keyring (no blind key iteration).
  const legacyNoKid = await new SignJWT({ actor: alice })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer("dsh-agent-api")
    .setAudience("dsh-agent-run-control")
    .setIssuedAt()
    .setExpirationTime("30s")
    .sign(new TextEncoder().encode(KEY_V2));
  await assert.rejects(verifier.api("Bearer " + legacyNoKid), /UNAUTHENTICATED/);
});

test("内部密钥环：跨调用边密钥去重校验与 Chat->Stream 订阅能力轮换兼容", async () => {
  const keyringA = JSON.stringify({ activeKid: "k1", keys: { k1: KEY_V1 } });
  const keyringOverlap = JSON.stringify({ activeKid: "k2", keys: { k1: KEY_V1, k2: KEY_V2 } });
  assert.throws(() => assertDistinctKeyrings([keyringA, keyringOverlap]), /Distinct service secrets required/);

  // Chat capability signer (v2 active) -> Stream verifier (v1 + v2).
  const signCap = capabilitySigner(JSON.stringify({ activeKid: "v2", keys: { v2: KEY_V2 } }));
  const verifyCap = capabilityVerifier(JSON.stringify({ activeKid: "v1", keys: { v1: KEY_V1, v2: KEY_V2 } }));
  const sessionId = "01960000-0000-7000-8000-000000000099";
  const cap = await signCap(alice, sessionId);
  const exp = await verifyCap(cap.token, alice, sessionId);
  assert.equal(exp, cap.expiresAt);

  // Legacy plain-string secret still accepts legacy tokens without kid header.
  const verifyChat = chatVerifier(KEY_V1);
  const plainToken = await new SignJWT({ actor: alice })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer("dsh-agent-api")
    .setAudience("dsh-agent-chat")
    .setIssuedAt()
    .setExpirationTime("30s")
    .sign(new TextEncoder().encode(KEY_V1));
  assert.equal((await verifyChat("Bearer " + plainToken)).uid, alice.uid);
});
