// Upgrade/test the native cookie boundary without changing passwords, mail settings or business data.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { iamAdmin } from "./email-login.mjs";
import { root, state, settings, serviceEnvironment } from "./platform.mjs";
import { webLogin, webRequest } from "./web-client.mjs";
import { postgres, sessionStore, sessionHash } from "../../dsh-agent-web/dist/sessions.js";

async function configure() {
  const admin = await iamAdmin();
  for (const clientId of ["agent-web", "agent-web-email"]) {
    const clients = await admin("/clients?clientId=" + clientId);
    if (!clients.length && clientId === "agent-web-email") continue;
    assert.equal(clients.length, 1, "Expected native IAM client");
    const client = await admin("/clients/" + clients[0].id);
    assert.ok(client.publicClient && client.redirectUris.includes("http://localhost:3000/callback"), "Unexpected client configuration");
    await admin("/clients/" + client.id, "PUT", { ...client, attributes: { ...client.attributes, "post.logout.redirect.uris": "http://localhost:3000/" } });
    console.log(clientId + ": logout return URI configured; other client settings retained");
  }
}
async function test() {
  const report = { checkedAt: new Date().toISOString(), complete: false, checks: [] };
  const pass = name => { report.checks.push(name); console.log("PASS " + name); };
  const env = await serviceEnvironment("web"), database = postgres(env.DATABASE_URL), store = sessionStore(database.db, env.WEB_SESSION_ENCRYPTION_KEY);
  let session;
  try {
    const config = await settings(), admin = await iamAdmin();
    session = await webLogin(); assert.ok(/HttpOnly; SameSite=Lax/.test(session.cookieHeader), "Session cookie flags missing");
    const restored = await webRequest(session, "GET", "/auth/session"); assert.equal((await restored.json()).authenticated, true);
    const identity = await webRequest(session, "GET", "/api/v1/me"); assert.equal(identity.status, 200); assert.equal((await identity.json()).uid, config.users[0].uid);
    pass("Real Keycloak PKCE + HttpOnly session + page restoration + API identity");
    for (const extra of [{ "x-csrf-token": "wrong" }, { origin: "https://evil.invalid" }]) {
      const denied = await webRequest(session, "POST", "/api/v1/sessions", {}, extra); assert.equal(denied.status, 403); await denied.body?.cancel();
    }
    pass("Missing/forged CSRF and foreign origin denied before business writes");
    const hash = sessionHash(session.cookie.split("=")[1]), row = (await database.db.query("SELECT encrypted_payload FROM web.browser_sessions WHERE id_hash=$1", [hash])).rows[0];
    const record = await store.locked(hash, async s => s); assert.ok(record?.tokens);
    assert.ok(!row.encrypted_payload.includes(record.tokens.refresh) && !row.encrypted_payload.includes(record.tokens.access));
    await assert.rejects(database.db.query("SELECT 1 FROM chat.messages LIMIT 1"), e => e.code === "42501");
    pass("Session payload encrypted; Web database role denied business tables");
    await store.locked(hash, async (s, save) => { s.tokens.accessUntil = 0; await save(s); });
    const refreshed = await webRequest(session, "GET", "/api/v1/me"); assert.equal(refreshed.status, 200); await refreshed.body?.cancel();
    const next = await store.locked(hash, async s => s); assert.ok(next.tokens.accessUntil > Date.now());
    pass("Real Keycloak refresh performed exclusively by server");
    if (process.argv.includes("--restart-web")) {
      const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolve(root, "dsh-agent-deploy/native/platform.ps1"), "-Action", "Restart", "-Services", "web"], { cwd: root, windowsHide: true, stdio: "inherit" });
      await new Promise((ok, fail) => { child.once("error", fail); child.once("exit", code => code === 0 ? ok() : fail(new Error("Web restart failed"))); });
      const after = await webRequest(session, "GET", "/auth/session"); assert.equal((await after.json()).authenticated, true);
      pass("Actual Web process restart retains the same browser session");
    }
    const sid = JSON.parse(Buffer.from(next.tokens.access.split(".")[1], "base64url")).sid;
    assert.ok((await admin(`/users/${config.users[0].uid}/sessions`)).some(s => s.id === sid));
    const logout = await webRequest(session, "POST", "/auth/logout", {}); assert.equal(logout.status, 200); assert.equal((await logout.json()).identityLogout, "complete");
    assert.ok(/Max-Age=0/.test(logout.headers.getSetCookie()[0] ?? ""), "Logout must expire the session cookie");
    const denied = await webRequest(session, "GET", "/api/v1/me"); assert.equal(denied.status, 401); await denied.body?.cancel();
    assert.ok(!(await admin(`/users/${config.users[0].uid}/sessions`)).some(s => s.id === sid)); session = undefined;
    pass("Logout revokes real Keycloak session and rejects old platform cookie"); report.complete = true;
  } finally {
    if (session) { try { const r = await webRequest(session, "POST", "/auth/logout", {}); await r.body?.cancel(); } catch {} }
    await database.close(); await mkdir(resolve(state, "test-reports"), { recursive: true });
    await writeFile(resolve(state, "test-reports/web-session-latest.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    console.log(JSON.stringify({ complete: report.complete, passed: report.checks.length }));
  }
}
try {
  assert.ok(process.argv.slice(3).every(a => a === "--restart-web"));
  if (process.argv[2] === "configure") await configure();
  else if (process.argv[2] === "test") await test();
  else throw new Error("Usage: web-session.mjs configure | test [--restart-web]");
} catch (e) { console.error("Web session operation failed:", e.message); process.exitCode = 1; }
