import test from "node:test";
import assert from "node:assert/strict";
import { discoverModelCatalog } from "../dsh-agent-runtime-dsh/src/model-catalog.js";
test("官方模型能力发现：窗口及输出取实际元数据，旧Flash名称映射且不泄露凭据", async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++; assert.equal(String(url), "https://api.deepseek.com/models"); assert.equal(init?.redirect, "error");
    return Response.json({ data: [{ id: "deepseek-flash", name: "Flash", context_window: 1048576, max_output_tokens: 393216 }] });
  };
  const data = await discoverModelCatalog("fixture-secret", "https://api.deepseek.com/");
  assert.equal(data.find(m => m.id === "deepseek-v4-flash")?.maxTokens, 393216);
  assert.equal(data[0]?.contextWindow, 1048576); assert.equal(JSON.stringify(data).includes("fixture-secret"), false);
  await assert.rejects(discoverModelCatalog("fixture-secret", "https://other.invalid/"), /Official/); assert.equal(calls, 1);
  globalThis.fetch = async () => Response.json({ data: [{ id: "deepseek-flash" }] });
  await assert.rejects(discoverModelCatalog("fixture-secret", "https://api.deepseek.com/"));
  globalThis.fetch = async () => new Response("", { status: 401 });
  await assert.rejects(discoverModelCatalog("fixture-secret", "https://api.deepseek.com/"), /HTTP 401/);
});
