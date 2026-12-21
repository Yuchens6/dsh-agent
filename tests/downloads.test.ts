import { PassThrough, Readable } from "node:stream";
import { once } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BinaryFile } from "@dsh-agent/contracts";
import { WorkspaceRepository } from "../dsh-agent-workspace/src/repository.js";
import { createWorkspaceApp } from "../dsh-agent-workspace/src/app.js";
import { serviceVerifier } from "../dsh-agent-workspace/src/auth.js";
import { createApiApp } from "../dsh-agent-api/src/app.js";
import { serviceClient } from "../dsh-agent-api/src/chat-client.js";
import { serviceDatabase, MemoryBlobs, serviceSecrets } from "./workspace-catalog-helpers.js";
import { alice, bob, otherTenant } from "./helpers.js";

test("文件下载：原始 UTF-8 字节、空文件、附件名、版本与所有者校验", async t => {
  const { db, pg } = await serviceDatabase("workspace"); t.after(() => pg.close());
  const blobs = new MemoryBlobs(), repo = new WorkspaceRepository(db, blobs), owned = await repo.ensure(alice);
  const workspace = createWorkspaceApp({ repository: repo, authenticate: serviceVerifier({ api: serviceSecrets.apiWorkspace, chat: serviceSecrets.chatWorkspace }), ready: async () => {} });
  t.after(() => workspace.close());
  const address = await workspace.listen({ host: "127.0.0.1", port: 0 });
  const api = createApiApp({ authenticate: async header => header === "bob" ? bob : header === "other" ? otherTenant : alice,
    chat: async () => { throw new Error("Unused"); }, workspace: serviceClient(address, serviceSecrets.apiWorkspace, "dsh-agent-workspace") });
  t.after(() => api.close());
  const url = (path: string, version: string) => `/api/v1/workspaces/${owned.id}/download?${new URLSearchParams({ path, version })}`;
  for (const [path, content] of [["输出/中文报告.md", "\uFEFF# 标题\r\n测试\r\n"], ["empty.txt", ""], ["page.html", "<script>alert(1)</script>"]] as const) {
    const file = await repo.write(alice, owned.id, { path, content, expectedVersion: null });
    const target = url(path, file.version), res = await api.inject(target);
    assert.equal(res.statusCode, 200, res.body); assert.deepEqual(res.rawPayload, Buffer.from(content));
    assert.equal(res.headers["content-type"], "text/plain; charset=utf-8");
    assert.equal(res.headers["cache-control"], "no-store"); assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.match(String(res.headers["content-disposition"]), /^attachment;/);
    assert.ok(String(res.headers["content-disposition"]).includes("filename*=UTF-8''" + encodeURIComponent(path.split("/").at(-1)!)));
    for (const actor of ["bob", "other"]) assert.equal((await api.inject({ url: target, headers: { authorization: actor } })).statusCode, 404);
    const payload = await repo.download(alice, owned.id, path, file.version);
    assert.equal(BinaryFile.safeParse(payload).success, false, "renderer protocol remains PPTX-only");
    const replacement = await repo.write(alice, owned.id, { path, content: "replacement", expectedVersion: file.version });
    assert.equal((await api.inject(target)).statusCode, 404);
    await repo.delete(alice, owned.id, path, replacement.version);
    assert.equal((await api.inject(url(path, replacement.version))).statusCode, 404);
  }
  assert.equal((await api.inject(url("../secret", randomUUID()))).statusCode, 400);
  assert.equal((await api.inject(`/api/v1/workspaces/${owned.id}/download?path=report.md`)).statusCode, 400);
  const file = await repo.write(alice, owned.id, { path: "broken.txt", content: "original", expectedVersion: null });
  blobs.objects.set(`${owned.id}/${file.version}`, Buffer.from("short"));
  assert.equal((await api.inject(url(file.path, file.version))).statusCode, 503);
  blobs.objects.delete(`${owned.id}/${file.version}`);
  const unavailable = await api.inject(url(file.path, file.version));
  assert.equal(unavailable.statusCode, 503); assert.doesNotMatch(unavailable.body, /missing blob|object_key/);
});

test("工作区流式下载限制并发，取消后释放对象连接和名额", { timeout: 15000 }, async t => {
  const { db, pg } = await serviceDatabase("workspace");
  t.after(() => pg.close());
  const held = new PassThrough();
  let opens = 0;
  class StreamingBlobs extends MemoryBlobs {
    async open(key: string) {
      if (++opens === 1) { held.write("a"); return held; }
      return Readable.from([this.objects.get(key)!]);
    }
  }
  const repo = new WorkspaceRepository(db, new StreamingBlobs());
  const owned = await repo.ensure(alice);
  const file = await repo.write(alice, owned.id, { path: "test.txt", content: "abc", expectedVersion: null });
  const workspace = createWorkspaceApp({ repository: repo, downloadConcurrency: 1,
    authenticate: serviceVerifier({ api: serviceSecrets.apiWorkspace, chat: serviceSecrets.chatWorkspace }), ready: async () => {} });
  const address = await workspace.listen({ host: "127.0.0.1", port: 0 });
  const api = createApiApp({ authenticate: async () => alice, chat: async () => assert.fail(),
    workspace: serviceClient(address, serviceSecrets.apiWorkspace, "dsh-agent-workspace") });
  const url = await api.listen({ host:"127.0.0.1", port:0 }) + "/api/v1/workspaces/"+owned.id+"/download?path=test.txt&version="+file.version;
  const abort = new AbortController();
  t.after(async () => { abort.abort(); held.destroy(); await api.close(); await workspace.close(); });
  const first = await fetch(url, { signal: abort.signal });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-length"), "3");
  const rejected = await fetch(url);
  await rejected.text();
  assert.equal(rejected.status, 503);
  assert.equal(opens, 1);
  const released = once(held, "close");
  abort.abort();
  await released;
  assert.equal(await (await fetch(url)).text(), "abc");
  assert.equal(opens, 2);
});
