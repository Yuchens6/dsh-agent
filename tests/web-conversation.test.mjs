import test from "node:test";
import assert from "node:assert/strict";
import { conversationDraft, submitFirstMessage, submitNextMessage } from "../dsh-agent-web/public/conversation.mjs";
const selected = { id: "agent-a", version: 3, name: "测试智能体" };

test("前端首发：按服务端声明的文本容量提交长消息，旧服务仍使用兼容上限", async () => {
  const content = "长文本".repeat(20000); let calls = 0;
  const api = async (_path, _method, body) => { calls++; assert.equal(body.content, content); return { session: { id: "one" }, message: { id: "long" } }; };
  await assert.rejects(submitFirstMessage(conversationDraft(selected), content, api), /传输容量/); assert.equal(calls, 0);
  await submitFirstMessage(conversationDraft(selected), content, api, 4194304); assert.equal(calls, 1);
});

test("前端新对话：选择只创建内存草稿，首发合并并发并固定定义版本", async () => {
  const draft = conversationDraft(selected); assert.equal(draft.attempt, null); assert.equal(draft.inFlight, null);
  let calls = 0, release; const gate = new Promise(resolve => { release = resolve; });
  const api = async (path, method, body, key) => { calls++; assert.equal(path, "/sessions/start"); assert.equal(method, "POST");
    assert.deepEqual(body.definition, { id: "agent-a", version: 3 }); assert.equal(body.content, "hello"); assert.ok(key); await gate; return { session: { id: "one" }, message: { id: "first" } }; };
  const first = submitFirstMessage(draft, " hello ", api), second = submitFirstMessage(draft, "hello", api);
  assert.equal(first, second); await Promise.resolve(); assert.equal(calls, 1);
  release(); assert.deepEqual(await first, await second); assert.equal(draft.inFlight, null);
});

test("前端首发：响应丢失重试原请求，不因正文/定义变动另建会话", async () => {
  const draft = conversationDraft(selected), requests = []; let fail = true;
  const api = async (...args) => { requests.push(args); if (fail) throw new Error("response lost"); return { session: { id: "one" }, message: { id: "first" } }; };
  await assert.rejects(submitFirstMessage(draft, "hello", api), /lost/);
  await assert.rejects(submitFirstMessage(draft, "different", api), /上次发送结果尚未确认/);
  assert.equal(requests.length, 1);
  draft.definition.version = 9; fail = false;
  await submitFirstMessage(draft, "hello", api);
  assert.deepEqual(requests[0], requests[1]);
});

test("前端首发：确定拒绝允许修改重试，但不确定请求之后的429不能更换幂等键", async () => {
  const draft = conversationDraft(selected);
  await assert.rejects(submitFirstMessage(draft, " ", () => { throw new Error("must not call"); }));
  await assert.rejects(submitFirstMessage(draft, "hello", async () => { throw Object.assign(new Error("limited"), { status: 429 }); }));
  assert.equal(draft.attempt, null);
  await assert.rejects(submitFirstMessage(draft, "edited", async () => { throw new Error("unknown outcome"); }));
  const key = draft.attempt.key;
  await assert.rejects(submitFirstMessage(draft, "edited", async () => { throw Object.assign(new Error("limited"), { status: 429 }); }));
  assert.equal(draft.attempt.key, key);
  await assert.rejects(submitFirstMessage(draft, "another", async () => {}), /上次发送结果尚未确认/);
});

test("续聊取消只做只读检查；确认后重试保留同一消息、附件、目标和幂等键", async () => {
  const attempt = { session: "one", content: "继续", key: "message-1", attachmentIds: ["notes"] };
  const plan = { sessionId: "one", definitionId: "agent", fromVersion: 1, targetVersion: 2, idle: true, compatible: false };
  const posts = [];
  let checks = 0;
  const api = async (path, method, body, key) => {
    if (path === "/sessions/one/upgrade") { checks++; return plan; }
    posts.push({ path, method, body, key });
    if (posts.length === 1) throw new Error("lost");
    return { id: "accepted" };
  };
  assert.equal(await submitNextMessage(attempt, api, () => null), null);
  assert.equal(posts.length, 0);
  assert.equal(attempt.body, undefined);
  await assert.rejects(submitNextMessage(attempt, api, () => "upgrade"), /lost/);
  assert.equal((await submitNextMessage(attempt, api, () => assert.fail())).id, "accepted");
  assert.equal(checks, 2);
  assert.deepEqual(posts[0], { path: "/sessions/one/messages", method: "POST", key: "message-1",
    body: { content: "继续", attachmentIds: ["notes"], versionChoice: { ...plan, action: "upgrade" } } });
  assert.deepEqual(posts[1], posts[0]);
});

test("续聊自动升级、保留旧版和忙碌状态", async () => {
  for (const [compatible, idle, expected] of [[true,true,"upgrade"],[false,true,"keep"],[false,false,null]]) {
    const attempt = { session: "one", content: "继续", key: "message-1", attachmentIds: [] };
    const api = async (_path, method, body) => {
      if (!method) return { sessionId: "one", fromVersion: 1, targetVersion: 2, idle, compatible };
      assert.ok(idle);
      return body.versionChoice.action;
    };
    const result = submitNextMessage(attempt, api, () => { assert.ok(!compatible && idle); return "keep"; });
    if (idle) assert.equal(await result, expected);
    else await assert.rejects(result, /上一轮/);
  }
});
