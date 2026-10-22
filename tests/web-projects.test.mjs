import test from "node:test";
import assert from "node:assert/strict";
import { conversationDraft, submitFirstMessage } from "../dsh-agent-web/public/conversation.mjs";
import { submitProject } from "../dsh-agent-web/public/projects.mjs";
test("项目首发：项目绑定冻结到首次请求，失败重试不跨项目", async () => {
  const draft = conversationDraft({ id: "agent", version: 1, name: "测试" }, "project-a"), requests = [];
  const api = async (...args) => { requests.push(args); if (requests.length === 1) throw new Error("lost"); return {}; };
  await assert.rejects(submitFirstMessage(draft, "hello", api)); draft.projectId = "project-b";
  await submitFirstMessage(draft, "hello", api);
  assert.deepEqual(requests[0], requests[1]); assert.equal(requests[1][2].projectId, "project-a");
});
test("项目创建：合并重复提交、保留不确定请求的幂等键，禁止换正文重试", async () => {
  const draft = { attempt: null, inFlight: null }, requests = []; let fail = true;
  const api = async (...args) => { requests.push(args); if (fail) throw new Error("lost"); return { id: "created" }; };
  const first = submitProject(draft, { name: "A" }, api), duplicate = submitProject(draft, { name: "A" }, api);
  assert.equal(first, duplicate); await assert.rejects(first);
  await assert.rejects(submitProject(draft, { name: "B" }, api), /尚未确认/); fail = false;
  assert.equal((await submitProject(draft, { name: "A" }, api)).id, "created");
  assert.deepEqual(requests[0], requests[1]); assert.equal(draft.attempt, null);
});
