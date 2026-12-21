import { streamWatch } from "./stream-watch.js";
import { observedFetch as fetch } from "@dsh-agent/observability";
import { createHash, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { opaque, sessionHash, type BrowserSession, type SessionStore, type Tokens } from "./sessions.js";

export interface AuthConfig {
  issuer: string; publicOrigin: string; clientId: string; emailClientId?: string; sessions: SessionStore;
  idleMs?: number; absoluteMs?: number; now?: () => number;
}
class AuthError extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }
const equal = (a: unknown, b: string) => typeof a === "string" && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function registerAuth(app: FastifyInstance, config: AuthConfig) {
  const origin = new URL(config.publicOrigin).origin, issuer = config.issuer.replace(/\/$/, ""), now = config.now ?? Date.now;
  const secure = origin.startsWith("https:"), cookieName = secure ? "__Host-dsh_session" : "dsh_session";
  const idleMs = config.idleMs ?? 30 * 60_000, absoluteMs = config.absoluteMs ?? 12 * 3600_000;
  if (!secure && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname)) throw new Error("Public Web origin requires HTTPS");
  if (!Number.isFinite(idleMs) || idleMs < 60_000 || !Number.isFinite(absoluteMs) || absoluteMs < idleMs || absoluteMs > 7 * 86400_000) throw new Error("Invalid session lifetime");
  const jwks = createRemoteJWKSet(new URL(issuer + "/protocol/openid-connect/certs"), { timeoutDuration: 5000 });
  const store = config.sessions;
  const cookie = (reply: FastifyReply, value: string, until: number) => reply.header("set-cookie",
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor((until - now()) / 1000))}${secure ? "; Secure" : ""}`);
  function id(req: FastifyRequest) {
    const values = (req.headers.cookie ?? "").split(";").map(v => v.trim()).filter(v => v.startsWith(cookieName + "="));
    if (values.length !== 1) return null;
    const value = values[0]!.slice(cookieName.length + 1);
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? sessionHash(value) : null;
  }
  const live = (s: BrowserSession | null) => Boolean(s && !s.revocation && s.expiresAt > now() && s.seenAt + idleMs > now());
  const streams = streamWatch(async hash => {
    const session = await store.read(hash);
    return Boolean(live(session) && session?.tokens && session.tokens.refreshUntil > now());
  });
  const touchMs = Math.min(30000, Math.floor(idleMs / 10));
  function csrf(req: FastifyRequest, session: BrowserSession) {
    if (req.headers.origin !== origin || !equal(req.headers["x-csrf-token"], session.csrf)) throw new AuthError(403, "CSRF_REJECTED");
  }
  async function protocol(path: string, values: Record<string, string>) {
    return fetch(issuer + "/protocol/openid-connect/" + path, { method: "POST", redirect: "error", signal: AbortSignal.timeout(8000), body: new URLSearchParams(values) });
  }
  async function tokens(response: Response, clientId: string, nonce?: string, subject?: string): Promise<Tokens> {
    if (!response.ok) { await response.body?.cancel(); throw new AuthError(response.status === 400 || response.status === 401 ? 401 : 503, "AUTH_PROVIDER_UNAVAILABLE"); }
    // Token responses are small; bound allocation even for an unexpected provider response.
    let text = "";
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    try { for (;;) { const chunk = await reader.read(); if (chunk.done) break; text += decoder.decode(chunk.value, { stream: true }); if (text.length > 64000) throw new Error("Oversized token response"); } }
    finally { await reader.cancel(); }
    const value = JSON.parse(text);
    if (typeof value.access_token !== "string" || typeof value.refresh_token !== "string" || !value.access_token || !value.refresh_token ||
      value.token_type?.toLowerCase() !== "bearer" || !Number.isFinite(value.expires_in) || value.expires_in <= 0 ||
      !Number.isFinite(value.refresh_expires_in) || value.refresh_expires_in <= 0) throw new Error("Invalid token response");
    let sub = subject;
    if (nonce || value.id_token) {
      if (typeof value.id_token !== "string") throw new Error("Missing identity token");
      const { payload } = await jwtVerify(value.id_token, jwks, { issuer, audience: clientId, algorithms: ["RS256"] });
      if (!payload.sub || (subject && payload.sub !== subject) || (nonce && !equal(payload.nonce, nonce))) throw new Error("Identity token mismatch");
      if ((payload.azp && payload.azp !== clientId) || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId)) throw new Error("Identity token client mismatch");
      sub = payload.sub;
    }
    if (!sub) throw new Error("Missing identity");
    return { access: value.access_token, refresh: value.refresh_token, subject: sub,
      accessUntil: now() + value.expires_in * 1000, refreshUntil: now() + value.refresh_expires_in * 1000 };
  }
  function revoke(s: BrowserSession) {
    s.login = undefined; s.exchangeId = undefined; s.revocation = { retryAt: now(), attempts: 0 };
    s.expiresAt = Math.max(s.expiresAt, now() + 86400_000);
  }
  async function renew(s: BrowserSession, save: (s: BrowserSession | null) => Promise<void>): Promise<string | null> {
    if (!s.tokens || !s.clientId) return null;
    if (s.tokens.refreshUntil <= now()) { revoke(s); await save(s); return null; }
    if (s.tokens.accessUntil > now() + 30_000 && now() - s.seenAt < touchMs) return s.tokens.access;
    if (s.tokens.accessUntil <= now() + 30_000) {
      try { s.tokens = await tokens(await protocol("token", { grant_type: "refresh_token", client_id: s.clientId, refresh_token: s.tokens.refresh }), s.clientId, undefined, s.tokens.subject); }
      catch (error) {
        // Do not roll back to a possibly consumed refresh token after an ambiguous response.
        revoke(s); await save(s); return null;
      }
    }
    s.seenAt = now(); await save(s); return s.tokens.access;
  }
  // Fast reads never mutate a shared snapshot. Refresh, expiry and activity
  // persistence lock and re-read the row before using any refresh token.
  async function identity(hash: string, mutation?: FastifyRequest) {
    const snapshot = await store.read(hash);
    if (!snapshot || snapshot.revocation) return null;
    if (live(snapshot)) {
      if (!snapshot.tokens) return { csrfToken: snapshot.csrf, access: null };
      if (mutation) csrf(mutation, snapshot);
      if (snapshot.clientId && snapshot.tokens.accessUntil > now() + 30_000 &&
          snapshot.tokens.refreshUntil > now() && now() - snapshot.seenAt < touchMs) {
        return { csrfToken: snapshot.csrf, access: snapshot.tokens.access };
      }
    }
    return store.locked(hash, async (s, save) => {
      if (!s || !live(s)) {
        if (s?.tokens && !s.revocation) { revoke(s); await save(s); }
        return null;
      }
      if (mutation) csrf(mutation, s);
      const access = await renew(s, save);
      return s.revocation ? null : { csrfToken: s.csrf, access };
    });
  }
  async function retryRevocation(hash: string): Promise<boolean> {
    return store.locked(hash, async (s, save) => {
      if (!s?.revocation) return true;
      if (s.revocation.retryAt > now()) return false;
      try {
        if (s.tokens && s.clientId) {
          const response = await protocol("logout", { client_id: s.clientId, refresh_token: s.tokens.refresh });
          await response.body?.cancel(); if (!response.ok) throw new Error("Identity logout failed");
        }
        await save(null); return true;
      } catch {
        s.revocation.attempts++; s.revocation.retryAt = now() + Math.min(300_000, 5000 * 2 ** Math.min(s.revocation.attempts, 6));
        await save(s); return false;
      }
    });
  }
  let maintenance: Promise<void> | undefined;
  const maintain = () => maintenance ??= (async () => {
    // Bounded batch: a provider outage must not hold shutdown or consume the whole DB pool.
    await Promise.all((await store.pending(now())).slice(0, 2).map(retryRevocation));
    await store.sweep(now());
  })().catch(() => {}).finally(() => { maintenance = undefined; });
  const timer = setInterval(() => void maintain(), 5000); timer.unref();
  app.addHook("onReady", async () => { void maintain(); });
  app.addHook("preClose", async () => {
    clearInterval(timer);
    await streams.close();
    await maintenance;
  });
  app.addHook("onClose", async () => { clearInterval(timer); await maintenance; });

  app.get("/auth/session", async (req, reply) => {
    const hash = id(req);
    if (hash) {
      const result = await identity(hash);
      if (result) return { authenticated: Boolean(result.access), csrfToken: result.csrfToken };
    }
    const raw = opaque(), session = { csrf: opaque(), expiresAt: now() + 600_000, seenAt: now() };
    await store.create(sessionHash(raw), session); cookie(reply, raw, session.expiresAt);
    return { authenticated: false, csrfToken: session.csrf };
  });
  app.post("/auth/login", async (req, reply) => {
    const method = (req.body as { method?: string })?.method;
    const clientId = method === "password" ? config.clientId : method === "email" ? config.emailClientId : undefined;
    if (!clientId) throw new AuthError(400, "INVALID_LOGIN_METHOD");
    const hash = id(req); if (!hash) throw new AuthError(401, "UNAUTHENTICATED");
    return store.locked(hash, async (s, save) => {
      if (!s || !live(s)) throw new AuthError(401, "UNAUTHENTICATED"); csrf(req, s);
      if (s.tokens) throw new AuthError(409, "ALREADY_AUTHENTICATED");
      s.clientId = clientId; s.exchangeId = undefined;
      s.login = { state: opaque(), verifier: opaque(), nonce: opaque(), until: s.expiresAt };
      s.seenAt = now(); await save(s);
      // Renew the pre-auth cookie only to its original bounded handshake lifetime.
      const url = new URL(issuer + "/protocol/openid-connect/auth");
      url.search = new URLSearchParams({ client_id: clientId, redirect_uri: origin + "/callback", response_type: "code", scope: "openid",
        state: s.login.state, nonce: s.login.nonce, code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(s.login.verifier).digest("base64url"), prompt: "login" }).toString();
      return { authorizationUrl: url.href };
    });
  });
  app.get("/callback", async (req, reply) => {
    const query = req.query as Record<string, unknown>, hash = id(req);
    if (!hash || typeof query.state !== "string") return reply.redirect("/?auth_error=invalid_login");
    // Commit one-time consumption before the provider call: failures cannot replay the handshake.
    const attempt = await store.locked(hash, async (s, save) => {
      if (!s || !live(s) || !s.login || s.login.until <= now() || !equal(query.state, s.login.state) || !s.clientId) return null;
      const value = { ...s.login, clientId: s.clientId }; s.exchangeId = s.login.state; s.login = undefined; await save(s); return value;
    });
    if (!attempt || typeof query.code !== "string" || query.code.length > 8192 || query.error) return reply.redirect("/?auth_error=invalid_login");
    let received: Tokens | undefined;
    try {
      received = await tokens(await protocol("token", { grant_type: "authorization_code", client_id: attempt.clientId, code: query.code,
        code_verifier: attempt.verifier, redirect_uri: origin + "/callback" }), attempt.clientId, attempt.nonce);
      const raw = opaque();
      const accepted = await store.locked(hash, async (s, save) => {
        if (!s || !live(s) || s.exchangeId !== attempt.state || s.login || s.tokens || s.clientId !== attempt.clientId) return false;
        await save({ csrf: opaque(), expiresAt: now() + absoluteMs, seenAt: now(), clientId: attempt.clientId, tokens: received }, sessionHash(raw));
        return true;
      });
      if (!accepted) { await store.create(sessionHash(opaque()), { csrf: opaque(), expiresAt: now() + 86400_000, seenAt: now(), clientId: attempt.clientId, tokens: received, revocation: { retryAt: now(), attempts: 0 } }); return reply.redirect("/?auth_error=invalid_login"); }
      cookie(reply, raw, now() + absoluteMs); return reply.redirect("/");
    } catch {
      // If persistence failed after a successful exchange, revoke orphaned provider credentials.
      if (received) {
        try { await store.create(sessionHash(opaque()), { csrf: opaque(), expiresAt: now() + 86400_000, seenAt: now(), clientId: attempt.clientId, tokens: received, revocation: { retryAt: now(), attempts: 0 } }); }
        catch { try { const r = await protocol("logout", { client_id: attempt.clientId, refresh_token: received.refresh }); await r.body?.cancel(); } catch {} }
      }
      return reply.redirect("/?auth_error=login_failed");
    }
  });
  app.post("/auth/logout", async (req, reply) => {
    const hash = id(req); if (!hash) throw new AuthError(401, "UNAUTHENTICATED");
    const clientId = await store.locked(hash, async (s, save) => {
      if (!s) throw new AuthError(401, "UNAUTHENTICATED"); csrf(req, s);
      if (s.revocation) return s.clientId;
      revoke(s); await save(s); return s.clientId;
    });
    // Local revocation committed first; provider failure never restores the local session.
    streams.cancel(hash);
    cookie(reply, "", 0);
    let complete = false;
    try { complete = await retryRevocation(hash); } catch { /* Local logout is committed; the durable worker will retry. */ }
    // Front-channel visit clears the identity provider's own browser cookies. No tokens in URL.
    const logout = new URL(issuer + "/protocol/openid-connect/logout");
    logout.search = new URLSearchParams({ client_id: clientId ?? config.clientId, post_logout_redirect_uri: origin + "/", state: opaque() }).toString();
    return { loggedOut: true, identityLogout: complete ? "complete" : "pending", logoutUrl: logout.href };
  });
  app.post("/auth/token", async (_req, reply) => reply.code(410).send({ error: { code: "BROWSER_TOKEN_ENDPOINT_REMOVED" } }));
  async function access(req: FastifyRequest, reply: FastifyReply) {
    if (req.headers.authorization) throw new AuthError(400, "BROWSER_BEARER_NOT_ALLOWED");
    const hash = id(req); if (!hash) throw new AuthError(401, "UNAUTHENTICATED");
    const token = (await identity(hash, ["GET", "HEAD"].includes(req.method) ? undefined : req))?.access;
    if (!token) { cookie(reply, "", 0); throw new AuthError(401, "UNAUTHENTICATED"); }
    return token;
  }
  function watch(req: FastifyRequest, controller: AbortController) {
    return streams.watch(id(req)!, controller);
  }
  return { access, watch, cookieName, isAuthError: (error: unknown): error is AuthError => error instanceof AuthError, maintain };
}
