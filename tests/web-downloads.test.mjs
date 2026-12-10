import test from "node:test";
import assert from "node:assert/strict";
import { downloadUrl, downloadWorkspaceFile } from "../dsh-agent-web/public/downloads.mjs";
const workspace = "11111111-1111-4111-8111-111111111111", version = "22222222-2222-4222-8222-222222222222";
const file = { path: "输出/报告 #1&.html", version, sizeBytes: 0 };
const headers = { "content-disposition": "attachment; filename=report.html" };

test("浏览器下载：同源 Cookie、版本固定、中文文件名及原始字节", async () => {
  const url = new URL(downloadUrl(workspace, file), "http://localhost");
  assert.equal(url.searchParams.get("path"), file.path); assert.equal(url.searchParams.get("version"), version);
  assert.throws(() => downloadUrl("https://evil.test", file));
  for (const bytes of [new Uint8Array(), new TextEncoder().encode("\uFEFF<script>中文</script>\r\n")]) {
    let saved = 0;
    await downloadWorkspaceFile(workspace, { ...file, sizeBytes: bytes.length }, {
      fetchImpl: async (target, options) => {
        assert.equal(target, downloadUrl(workspace, file)); assert.equal(options.credentials, "same-origin");
        assert.equal(options.redirect, "error"); assert.equal(options.cache, "no-store"); assert.ok(options.signal);
        return new Response(bytes, { headers });
      }, save: async (blob, name) => {
        saved++; assert.equal(name, "报告 #1&.html"); assert.equal(blob.type, "application/octet-stream");
        assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes);
      }
    });
    assert.equal(saved, 1);
  }
});

test("浏览器可以下载超过 8 MiB 的 PPTX 与大体积文本/HTML 文件",async()=>{
  const bytes=new Uint8Array(9*1024*1024);
  for (const name of ["课件.pptx", "离线交互课件.html", "长文档.md"]) {
    await downloadWorkspaceFile(workspace,{...file,path:name,sizeBytes:bytes.length},{
      fetchImpl:async()=>new Response(bytes,{headers}),save:async(blob)=>assert.equal(blob.size,bytes.length)
    });
  }
});

test("浏览器下载：权限、过期版本、错误响应与截断内容不保存", async () => {
  for (const [response, pattern] of [
    [new Response("", { status: 401 }), /登录已过期/], [new Response("", { status: 403 }), /权限/],
    [new Response("", { status: 404 }), /覆盖、删除/], [new Response("", { status: 503 }), /暂不可用/],
    [new Response("login page"), /下载响应无效/], [new Response("truncated", { headers }), /不完整/],
    [new Response(new Uint8Array(8 * 1024 * 1024 + 1), { headers }), /大小限制/]
  ]) {
    let calls = 0;
    await assert.rejects(downloadWorkspaceFile(workspace, file, {
      fetchImpl: async () => { calls++; return response; }, save: () => assert.fail("must not save invalid response")
    }), pattern);
    assert.equal(calls, 1, "never retry with a different version");
  }
});
