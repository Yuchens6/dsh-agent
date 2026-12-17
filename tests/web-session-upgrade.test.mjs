import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// Run the actual composer and native <dialog> in a disposable Chromium profile.
// Only the synthetic authenticated API fixture below is reachable from the test page.
test("Web 最近会话 → 发送 → 取消保留草稿 → 升级并且仅发送一次", { skip: !process.env.DSH_TEST_CHROME }, async t => {
  const assets = new URL("../dsh-agent-web/public/", import.meta.url);
  const profile = await mkdtemp(join(tmpdir(), "dsh-upgrade-browser-"));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const index = await readFile(new URL("index.html", assets), "utf8");
  const fixture = `<script type="module">
    const posts = [], session = { id: "s1", agentDefinitionId: "docs", agentDefinitionVersion: 1, title: "文档助手" };
    const replies = {
      "/auth/session": { authenticated: true, csrfToken: "test" },
      "/api/v1/me": { uid: "alice", tenantId: "team" },
      "/api/v1/sessions?limit=20": { items: [session] },
      "/api/v1/sessions/s1/upgrade": { sessionId: "s1", definitionId: "docs", fromVersion: 1, targetVersion: 2, idle: true, compatible: false },
    };
    window.fetch = async (path, init = {}) => {
      if (path === "/api/v1/sessions/s1/messages") {
        posts.push(JSON.parse(init.body));
        return Response.json({ id: "m1", sessionId: "s1", role: "user", content: "继续" }, { status: 202 });
      }
      if (path.startsWith("/events/")) return new Response(null, { status: 503 });
      return Response.json(replies[path] ?? { items: [], nextCursor: null });
    };
    const wait = () => new Promise(resolve => setTimeout(resolve, 50));
    const find = selector => document.querySelector(selector);
    try {
      await import("/app.mjs");
      find(".recent").click();
      await wait();
      const input = find("#message-input");
      input.value = "继续";
      input.dispatchEvent(new Event("input"));
      find(".composer").requestSubmit();
      await wait();
      const modal = find("dialog[open]");
      if (posts.length || !modal.textContent.includes("检查点")) throw Error("prompt");
      modal.querySelector("button").click();
      await wait();
      if (posts.length || find("#message-input").value !== "继续") throw Error("cancel");
      find(".composer").requestSubmit();
      await wait();
      find("dialog[open] button.primary").click();
      await wait();
      if (posts.length !== 1 || posts[0].versionChoice.action !== "upgrade" || posts[0].versionChoice.targetVersion !== 2 ||
          !find(".page-heading").textContent.includes("v2")) throw Error("submit");
      document.body.dataset.outcome = "passed";
    } catch (error) { document.body.dataset.outcome = error.message; }
  </script>`;
  const server = createServer(async (req, res) => {
    if (req.url === "/") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      return res.end(index.replace('<script type="module" src="/app.mjs"></script>', fixture));
    }
    if (/^\/[a-z-]+\.(css|mjs)$/.test(req.url)) {
      res.setHeader("content-type", req.url.endsWith(".css") ? "text/css" : "text/javascript");
      return res.end(await readFile(new URL(req.url.slice(1), assets)));
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { stdout } = await promisify(execFile)(process.env.DSH_TEST_CHROME, [
    "--headless", "--disable-background-networking", "--no-first-run", "--disable-sync", "--disable-extensions",
    "--user-data-dir=" + profile, "--dump-dom", "--virtual-time-budget=3000", "http://127.0.0.1:" + server.address().port,
  ], { windowsHide: true, timeout: 20000 });
  assert.equal(stdout.match(/<body data-outcome="([^"]+)"/)?.[1], "passed", stdout.slice(-700));
});
