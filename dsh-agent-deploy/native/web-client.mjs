// Native test client for the actual BFF cookie contract. Never prints authentication material.
import assert from "node:assert/strict";
import { settings } from "./platform.mjs";
export const webOrigin = "http://localhost:3000";
const issuer = "http://127.0.0.1:8081/realms/agent-local";
const unescape = s => s.replaceAll("&amp;", "&").replaceAll("&#x3d;", "=").replaceAll("&quot;", '"').replaceAll("&#39;", "'");
export async function webRequest(session, method, path, body, extra = {}) {
  assert.ok(path.startsWith("/") && !path.startsWith("//"));
  return fetch(webOrigin + path, { method, redirect: "manual", signal: AbortSignal.timeout(20000),
    headers: { origin: webOrigin, ...(session ? { cookie: session.cookie, "x-csrf-token": session.csrf } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
export async function webLogin(index = 0, { method = "password", emailCode } = {}) {
  const user = (await settings()).users[index]; assert.ok(user, "Unknown local user");
  const initial = await webRequest(null, "GET", "/auth/session"); assert.equal(initial.status, 200);
  const anonymous = { cookie: initial.headers.getSetCookie()[0].split(";")[0], csrf: (await initial.json()).csrfToken };
  const login = await webRequest(anonymous, "POST", "/auth/login", { method }); assert.equal(login.status, 200);
  const authorization = new URL((await login.json()).authorizationUrl), state = authorization.searchParams.get("state"), cookies = new Map();
  async function iam(url, init = {}) {
    assert.equal(new URL(url).origin, new URL(issuer).origin, "Unexpected credential destination");
    const r = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(15000), headers: { cookie: [...cookies].map(([k, v]) => k + "=" + v).join("; ") } });
    for (const item of r.headers.getSetCookie()) { const pair = item.split(";")[0], at = pair.indexOf("="); cookies.set(pair.slice(0, at), pair.slice(at + 1)); } return r;
  }
  let current = authorization.href, response = await iam(current);
  for (let i = 0; i < 12; i++) {
    const location = response.headers.get("location");
    if (location) {
      const next = new URL(location, current); await response.body?.cancel();
      if (next.origin + next.pathname === webOrigin + "/callback") {
        assert.ok(next.searchParams.get("state") === state, "OAuth state mismatch"); assert.ok(next.searchParams.get("code"), "Authorization failed");
        const callback = await webRequest(anonymous, "GET", next.pathname + next.search);
        assert.equal(callback.status, 302); assert.equal(callback.headers.get("location"), "/", "BFF code exchange failed"); await callback.body?.cancel();
        const cookieHeader = callback.headers.getSetCookie()[0], cookie = cookieHeader.split(";")[0];
        const restored = await webRequest({ cookie }, "GET", "/auth/session"), session = await restored.json();
        assert.equal(session.authenticated, true); assert.deepEqual(Object.keys(session).sort(), ["authenticated", "csrfToken"]);
        return { cookie, csrf: session.csrfToken, cookieHeader };
      }
      current = next.href; response = await iam(current); continue;
    }
    assert.equal(response.status, 200); const html = await response.text();
    const form = [...html.matchAll(/<form\b[^>]*\baction="([^"]+)"[^>]*>/gi)].find(m => m[1].includes("login-actions"));
    assert.ok(form, "IAM login form missing"); current = new URL(unescape(form[1]), current).href;
    const fields = html.includes('name="email-otp"')
      ? { "email-otp": await emailCode?.(user.username + "@example.invalid") }
      : method === "email" ? { username: user.username + "@example.invalid" } : { username: user.username, password: user.password, credentialId: "" };
    assert.ok(Object.values(fields).every(v => typeof v === "string"));
    response = await iam(current, { method: "POST", body: new URLSearchParams(fields) });
  }
  throw new Error("IAM login redirect limit reached");
}
