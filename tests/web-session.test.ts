import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import Fastify from "fastify";
import { PGlite } from "@electric-sql/pglite";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { createWebApp } from "../dsh-agent-web/src/app.js";
import { registerAuth } from "../dsh-agent-web/src/auth.js";
import { sessionStore, sessionHash, type Database } from "../dsh-agent-web/src/sessions.js";

const key = "ab".repeat(32), origin = "http://localhost:3000", host = { host: "localhost:3000" };
async function fixture(t: TestContext, publicOrigin = origin) {
  const pg = new PGlite(); await pg.exec("CREATE SCHEMA web");
  await pg.exec(await readFile(new URL("../dsh-agent-web/migrations/001_sessions.sql", import.meta.url), "utf8"));
  const db: Database = { query: (sql, values) => pg.query(sql, values), transaction: work => pg.transaction(tx => work({ query: (sql, values) => tx.query(sql, values) })) };
  // Undici may preconnect a replacement socket after aborting an SSE response.
  const store = sessionStore(db, key), iam = Fastify({ forceCloseConnections: true }), seen: Record<string, unknown>[] = [];
  iam.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, new URLSearchParams(String(body))));
  const pair = await generateKeyPair("RS256"), jwk = { ...await exportJWK(pair.publicKey), kid: "test", alg: "RS256" };
  let issuer = "", clock = Date.now(), refreshes = 0, logouts = 0, exchanges = 0, logoutStatus = 204, refreshStatus = 200;
  let wrongNonce = false, tokenGate: (() => Promise<void>) | undefined;
  const codes = new Map<string, URL>();
  iam.get("/realms/test/protocol/openid-connect/certs", async () => ({ keys: [jwk] }));
  iam.post("/realms/test/protocol/openid-connect/token", async (req, reply) => {
    const body = req.body as URLSearchParams, grant = body.get("grant_type");
    if (grant === "refresh_token") { refreshes++; if (refreshStatus !== 200) return reply.code(refreshStatus).send({ error: "invalid_grant" }); }
    let nonce: string | undefined;
    if (grant === "authorization_code") {
      exchanges++; const url = codes.get(body.get("code")!); codes.delete(body.get("code")!);
      assert.ok(url); assert.equal(body.get("client_id"), url.searchParams.get("client_id"));
      assert.equal(body.get("redirect_uri"), publicOrigin + "/callback");
      assert.equal(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"), url.searchParams.get("code_challenge"));
      nonce = wrongNonce ? "wrong" : url.searchParams.get("nonce")!; await tokenGate?.();
    }
    return { access_token: "secret-access", refresh_token: "secret-refresh-" + refreshes, token_type: "Bearer", expires_in: 300, refresh_expires_in: 3600,
      ...(nonce ? { id_token: await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(issuer).setAudience(body.get("client_id")!).setSubject("alice").setIssuedAt().setExpirationTime("5m").sign(pair.privateKey) } : {}) };
  });
  iam.post("/realms/test/protocol/openid-connect/logout", async (req, reply) => { logouts++; assert.ok((req.body as URLSearchParams).get("refresh_token")?.startsWith("secret-refresh")); return reply.code(logoutStatus).send(); });
  iam.route({ method: ["GET", "POST"], url: "/api/v1/me", handler: async req => { seen.push(req.headers); return { uid: "alice" }; } });
  iam.get("/api/v1/workspaces/fixture/download", async (req, reply) => {
    seen.push(req.headers);
    return reply.type("text/plain; charset=utf-8").header("content-disposition", "attachment; filename=report.md").send(Buffer.from("\uFEFF报告\r\n"));
  });
  iam.get("/events/v1/sessions/fixture", async (_req, reply) => {
    reply.hijack(); reply.raw.writeHead(200, { "content-type": "text/event-stream" }); reply.raw.write(": connected\n\n");
    const timer = setInterval(() => reply.raw.write(": heartbeat\n\n"), 100); reply.raw.once("close", () => clearInterval(timer));
  });
  const backend = await iam.listen({ host: "127.0.0.1", port: 0 }); issuer = backend + "/realms/test";
  const config = { apiUrl: backend, streamUrl: backend, issuer, publicOrigin, clientId: "agent-web", emailClientId: "agent-web-email", sessions: store, now: () => clock };
  const apps: ReturnType<typeof createWebApp>[] = [], newApp = () => { const app = createWebApp(config); apps.push(app); return app; }, app = newApp();
  t.after(async () => { await Promise.all(apps.map(a => a.close())); await iam.close(); await pg.close(); });
  const headers = { host: new URL(publicOrigin).host };
  const getCookie = (r: { headers: Record<string, unknown> }) => String(r.headers["set-cookie"]).split(";")[0]!;
  async function begin(method = "password") {
    const res = await app.inject({ url: "/auth/session", headers }); assert.equal(res.statusCode, 200);
    const cookie = getCookie(res), csrf = res.json().csrfToken;
    const started = await app.inject({ method: "POST", url: "/auth/login", headers: { ...headers, cookie, origin: publicOrigin, "x-csrf-token": csrf }, payload: { method } });
    assert.equal(started.statusCode, 200); const url = new URL(started.json().authorizationUrl);
    assert.equal(url.searchParams.get("prompt"), "login"); assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    const code = "code-" + Math.random(); codes.set(code, url);
    return { cookie, csrf, url, callback: "/callback?" + new URLSearchParams({ state: url.searchParams.get("state")!, code }) };
  }
  async function login(method = "password") {
    const initial = await begin(method), res = await app.inject({ url: initial.callback, headers: { ...headers, cookie: initial.cookie, "sec-fetch-site": "cross-site" } });
    assert.equal(res.statusCode, 302); assert.equal(res.headers.location, "/");
    const cookie = getCookie(res), session = await app.inject({ url: "/auth/session", headers: { ...headers, cookie } });
    assert.deepEqual(Object.keys(session.json()).sort(), ["authenticated", "csrfToken"]); assert.equal(session.json().authenticated, true);
    return { cookie, csrf: session.json().csrfToken as string, initial, setCookie: String(res.headers["set-cookie"]) };
  }
  return { app, newApp, config, db, store, pg, iam, seen, begin, login, advance: (ms: number) => { clock += ms; }, now: () => clock,
    counts: () => ({ refreshes, logouts, exchanges }), logoutStatus: (s: number) => { logoutStatus = s; }, refreshStatus: (s: number) => { refreshStatus = s; },
    wrongNonce: () => { wrongNonce = true; }, gate: (fn: () => Promise<void>) => { tokenGate = fn; } };
}
test("Web cookie: 安全头、会话旋转、加密令牌、服务重建后恢复", async t => {
  const f = await fixture(t), user = await f.login();
  const page = await f.app.inject({ url: "/", headers: host }); assert.match(page.body, /智能体工作台/);
  assert.match(String(page.headers["content-security-policy"]), /frame-ancestors 'none'/);
  assert.match(user.setCookie, /HttpOnly; SameSite=Lax; Max-Age=43200/); assert.doesNotMatch(user.setCookie, /Domain=|Secure/);
  assert.notEqual(user.cookie, user.initial.cookie); assert.notEqual(user.csrf, user.initial.csrf);
  assert.equal((await f.app.inject({ url: "/api/v1/me", headers: { ...host, cookie: user.initial.cookie } })).statusCode, 401);
  await f.app.close(); const restarted = f.newApp();
  const response = await restarted.inject({ url: "/api/v1/me", headers: { ...host, cookie: user.cookie, "x-tenant-id": "evil" } });
  assert.equal(response.statusCode, 200); assert.equal(response.json().uid, "alice"); assert.equal(f.seen[0]!.authorization, "Bearer secret-access");
  for (const header of ["cookie", "x-csrf-token", "x-tenant-id"]) assert.equal(f.seen[0]![header], undefined);
  const rows = await f.pg.query("SELECT * FROM web.browser_sessions"); assert.doesNotMatch(JSON.stringify(rows.rows), /secret-access|secret-refresh|alice/);
  assert.ok(!JSON.stringify(rows.rows).includes(user.cookie.split("=")[1]!));
  assert.equal((await restarted.inject({ url: "/.env", headers: host })).statusCode, 404);
});
test("Web 下载：Cookie 鉴权、附件头与原始字节穿透代理", async t => {
  const f = await fixture(t), url = "/api/v1/workspaces/fixture/download";
  assert.equal((await f.app.inject({ url, headers: host })).statusCode, 401);
  const user = await f.login(), res = await f.app.inject({ url, headers: { ...host, cookie: user.cookie } });
  assert.equal(res.statusCode, 200); assert.deepEqual(res.rawPayload, Buffer.from("\uFEFF报告\r\n"));
  assert.equal(res.headers["content-disposition"], "attachment; filename=report.md");
  assert.equal(res.headers["cache-control"], "no-store"); assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(f.seen[0]!.authorization, "Bearer secret-access"); assert.equal(f.seen[0]!.cookie, undefined);
});

test("Web cookie: HTTPS 安全 Cookie，拒绝公网明文部署", async t => {
  const f = await fixture(t, "https://agent.example"), user = await f.login();
  assert.match(user.setCookie, /^__Host-dsh_session=/); assert.match(user.setCookie, /; Secure$/); assert.doesNotMatch(user.setCookie, /Domain=/);
  assert.throws(() => createWebApp({ ...f.config, publicOrigin: "http://agent.example" }), /requires HTTPS/);
});
test("Web cookie: CSRF/Origin/Host/跨站/重复 Cookie/Bearer 校验", async t => {
  const f = await fixture(t), user = await f.login(), headers = { ...host, cookie: user.cookie };
  for (const extra of [{}, { origin }, { origin, "x-csrf-token": "bad" }, { origin: "https://evil.test", "x-csrf-token": user.csrf }])
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/me", headers: { ...headers, ...extra }, payload: {} })).statusCode, 403);
  assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/me", headers: { ...headers, origin, "x-csrf-token": user.csrf }, payload: {} })).statusCode, 200);
  assert.equal((await f.app.inject({ url: "/api/v1/me", headers: { ...headers, "sec-fetch-site": "cross-site" } })).statusCode, 403);
  const rejectedHost = await f.app.inject({ url: "/", headers: { host: "evil.test" } });
  assert.equal(rejectedHost.statusCode, 421);
  assert.match(String(rejectedHost.headers["x-trace-id"]), /^[a-f0-9]{32}$/);
  assert.equal((await f.app.inject({ url: "/api/v1/me", headers: { ...headers, authorization: "Bearer forged" } })).statusCode, 400);
  assert.equal((await f.app.inject({ url: "/api/v1/me", headers: { ...headers, cookie: user.cookie + "; " + user.cookie } })).statusCode, 401);
  assert.equal((await f.app.inject({ method: "POST", url: "/auth/token", headers: host, payload: {} })).statusCode, 410);
});
test("Web OIDC: 邮箱客户端、一次性回调、随机数校验、跨实例并发刷新", async t => {
  const f = await fixture(t), user = await f.login("email"); assert.equal(user.initial.url.searchParams.get("client_id"), "agent-web-email");
  assert.equal((await f.app.inject({ url: user.initial.callback, headers: { ...host, cookie: user.initial.cookie } })).headers.location, "/?auth_error=invalid_login"); assert.equal(f.counts().exchanges, 1);
  f.advance(280000); const replica = f.newApp();
  const responses = await Promise.all(Array.from({ length: 8 }, (_, n) => (n % 2 ? f.app : replica).inject({ url: "/api/v1/me", headers: { ...host, cookie: user.cookie } })));
  assert.ok(responses.every(r => r.statusCode === 200)); assert.equal(f.counts().refreshes, 1);
  const attempt = await f.begin(); f.wrongNonce();
  assert.equal((await f.app.inject({ url: attempt.callback, headers: { ...host, cookie: attempt.cookie } })).headers.location, "/?auth_error=login_failed");
  assert.equal((await f.app.inject({ url: attempt.callback, headers: { ...host, cookie: attempt.cookie } })).headers.location, "/?auth_error=invalid_login");
});
test("Web OIDC: 登录 CSRF 与过期/伪造 state 拒绝，不兑换令牌", async t => {
  const f = await fixture(t), attempt = await f.begin();
  assert.equal((await f.app.inject({ method: "POST", url: "/auth/login", headers: { ...host, cookie: attempt.cookie }, payload: { method: "password" } })).statusCode, 403);
  assert.equal((await f.app.inject({ url: attempt.callback.replace(/state=[^&]+/, "state=wrong"), headers: { ...host, cookie: attempt.cookie } })).headers.location, "/?auth_error=invalid_login");
  f.advance(600001); assert.equal((await f.app.inject({ url: attempt.callback, headers: { ...host, cookie: attempt.cookie } })).headers.location, "/?auth_error=invalid_login"); assert.equal(f.counts().exchanges, 0);
});
test("Web cookie: 空闲/绝对过期与刷新故障关闭会话", async t => {
  const f = await fixture(t), first = await f.login(); f.advance(1800001);
  assert.equal((await f.app.inject({ url: "/api/v1/me", headers: { ...host, cookie: first.cookie } })).statusCode, 401);
  const second = await f.login(); await f.store.locked(sessionHash(second.cookie.split("=")[1]!), async (s, save) => { s!.expiresAt = f.now() + 1000; await save(s); }); f.advance(1001);
  assert.equal((await f.app.inject({ url: "/api/v1/me", headers: { ...host, cookie: second.cookie } })).statusCode, 401);
  const third = await f.login(); f.refreshStatus(503); f.advance(280000);
  assert.equal((await f.app.inject({ url: "/api/v1/me", headers: { ...host, cookie: third.cookie } })).statusCode, 401); f.refreshStatus(200);
  assert.equal((await f.app.inject({ url: "/api/v1/me", headers: { ...host, cookie: third.cookie } })).statusCode, 401);
});
test("Web logout: 平台先失效、撤销故障持久化、恢复后重试", async t => {
  const f = await fixture(t), user = await f.login(); f.logoutStatus(503);
  const res = await f.app.inject({ method: "POST", url: "/auth/logout", headers: { ...host, cookie: user.cookie, origin, "x-csrf-token": user.csrf }, payload: {} });
  assert.equal(res.statusCode, 200); assert.equal(res.json().identityLogout, "pending"); assert.match(String(res.headers["set-cookie"]), /Max-Age=0/);
  const url = new URL(res.json().logoutUrl); assert.equal(url.searchParams.get("post_logout_redirect_uri"), origin + "/"); assert.equal(url.searchParams.has("id_token_hint"), false);
  const replica = f.newApp(); assert.equal((await replica.inject({ url: "/api/v1/me", headers: { ...host, cookie: user.cookie } })).statusCode, 401);
  assert.equal((await f.pg.query("SELECT retry_at FROM web.browser_sessions WHERE retry_at IS NOT NULL")).rows.length, 1);
  await f.app.close(); await replica.close(); f.advance(20000); f.logoutStatus(204);
  const worker = Fastify(), auth = registerAuth(worker, f.config); await auth.maintain(); await worker.close();
  assert.equal(f.counts().logouts, 2); assert.equal((await f.store.pending(f.now())).length, 0);
});
test("Web logout: 并发兑换不能复活已退出会话", async t => {
  const f = await fixture(t), attempt = await f.begin(); let release!: () => void, entered!: () => void;
  const started = new Promise<void>(r => { entered = r; }), hold = new Promise<void>(r => { release = r; }); f.gate(async () => { entered(); await hold; });
  const callback = f.app.inject({ url: attempt.callback, headers: { ...host, cookie: attempt.cookie } }); void callback.then(() => {}); await started;
  const logout = await f.app.inject({ method: "POST", url: "/auth/logout", headers: { ...host, cookie: attempt.cookie, origin, "x-csrf-token": attempt.csrf }, payload: {} });
  assert.equal(logout.statusCode, 200); release(); assert.equal((await callback).headers.location, "/?auth_error=invalid_login"); assert.equal((await f.store.pending(f.now())).length, 1);
});
test("Web session store: 密钥/行绑定防篡改，数据库故障安全关闭", async t => {
  const f = await fixture(t), user = await f.login(), hash = sessionHash(user.cookie.split("=")[1]!);
  assert.throws(() => sessionStore(f.db, "weak"), /32-byte/); await assert.rejects(sessionStore(f.db, "cd".repeat(32)).locked(hash, async () => true));
  await f.pg.query("UPDATE web.browser_sessions SET id_hash=$2 WHERE id_hash=$1", [hash, "wrong-row"]); await assert.rejects(f.store.locked("wrong-row", async () => true));
  const unavailable = createWebApp({ ...f.config, sessions: { ...f.store, ready: async () => { throw new Error("secret failure"); } } });
  const response = await unavailable.inject({ url: "/health/ready", headers: host }); assert.equal(response.statusCode, 503); assert.ok(!response.body.includes("secret failure")); await unavailable.close();
});
test("Web SSE: 退出立即中断当前实例事件流，已撤销会话不能建连", { timeout: 15000 }, async t => {
  const f = await fixture(t), user = await f.login(), base = await f.app.listen({ host: "127.0.0.1", port: 0 });
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const request = httpRequest(base + "/events/v1/sessions/fixture", { headers: { ...host, cookie: user.cookie } }, resolve); request.on("error", reject); request.end();
  });
  assert.equal(response.statusCode, 200); response.resume();
  const closed = new Promise<void>(resolve => response.once("close", resolve)); response.on("error", () => {});
  const logout = await f.app.inject({ method: "POST", url: "/auth/logout", headers: { ...host, cookie: user.cookie, origin, "x-csrf-token": user.csrf }, payload: {} });
  assert.equal(logout.statusCode, 200); await closed;
  assert.equal((await f.app.inject({ url: "/events/v1/sessions/fixture", headers: { ...host, cookie: user.cookie } })).statusCode, 401);
});
test("Web shutdown: 跨站拒绝及认证代理完成后能关闭真实 HTTP 连接", { timeout: 10000 }, async t => {
  const f = await fixture(t), user = await f.login(), base = await f.app.listen({ host: "127.0.0.1", port: 0 });
  await f.app.close();
  const web = createWebApp({ ...f.config, publicOrigin: base });
  await web.listen({ host: "127.0.0.1", port: Number(new URL(base).port) }); t.after(() => web.close());
  for (const requestOrigin of [base, "https://evil.invalid"]) {
    const fetched = await fetch(base + "/api/v1/me", { method: "POST", headers: { origin: requestOrigin, cookie: user.cookie, "x-csrf-token": "bad", "content-type": "application/json" }, body: "{}" });
    assert.equal(fetched.status, 403); await fetched.body?.cancel();
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const request = httpRequest(base + "/api/v1/me", { method: "POST", headers: { origin: requestOrigin, cookie: user.cookie, "x-csrf-token": "bad", "content-type": "application/json" } }, resolve);
      request.on("error", reject); request.end("{}");
    });
    assert.equal(response.statusCode, 403); for await (const _chunk of response) { /* drain */ }
  }
  const success = await fetch(base + "/api/v1/me", { headers: { ...host, cookie: user.cookie } });
  assert.equal(success.status, 200); await success.body?.cancel();
  // Browser/fetch pools may preconnect without ever sending an HTTP request.
  const preconnect = connect(Number(new URL(base).port), "127.0.0.1");
  await new Promise<void>(resolve => preconnect.once("connect", resolve));
  const closing = web.close();
  try { await Promise.race([closing, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("Web close exceeded 2s")), 2000); timer.unref(); })]); }
  finally { preconnect.destroy(); web.server.closeAllConnections(); await closing; }
});

test("Web 只读快照合并并发查询，活动时间合并写回，跨实例撤销后拒绝旧密文", async t => {
  const f = await fixture(t);
  const user = await f.login();
  const id = sessionHash(user.cookie.split("=")[1]!);
  const saved = new Map<string, Buffer>();
  let reads = 0, offline = false;
  const cache = {
    async get(key: string) {
      if (offline) throw new Error("Redis offline");
      const bytes = saved.get(key);
      return bytes ? { bytes, ttlMs: 30000 } : null;
    },
    async set(key: string, bytes: Buffer) { saved.set(key, bytes); },
    close() {},
  };
  const replica = sessionStore({
    ...f.db,
    query(sql, args) { reads++; return f.db.query(sql,args); },
  }, key, cache);
  const live = await Promise.all(Array.from({length: 100}, () => replica.read(id)));
  assert.equal(reads, 1);
  assert.ok(live.every(item => item?.tokens?.subject));
  assert.equal(saved.size, 1);
  assert.doesNotMatch([...saved.values()][0]!.toString(), /secret-access|secret-refresh|alice/);
  const headers = { ...host, cookie: user.cookie };
  const now = f.now();
  f.advance(10000);
  assert.equal((await f.app.inject({ url: "/api/v1/me", headers })).statusCode, 200);
  assert.equal((await replica.read(id))?.seenAt, now);
  f.advance(21000);
  assert.equal((await f.app.inject({ url: "/api/v1/me", headers })).statusCode, 200);
  assert.equal((await replica.read(id))?.seenAt, f.now());
  offline = true;
  assert.ok((await sessionStore(f.db, key, cache).read(id))?.tokens);
  offline = false;
  await f.store.locked(id, async (_,save) => save(null));
  assert.equal(await replica.read(id), null);
  assert.equal(await sessionStore(f.db, key, cache).read(id), null);
});
