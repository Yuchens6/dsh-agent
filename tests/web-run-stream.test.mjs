import test from "node:test";
import assert from "node:assert/strict";
import { createRunStream } from "../dsh-agent-web/public/run-stream.mjs";

const run = { sessionId: "s", messageId: "m", id: "r", attempt: 1 };
const stream = initial => createRunStream("s", "m", initial);
const event = (eventType, payload, eventId) => ({
  eventType, sessionId: "s", eventId, payload: { runId: "r", messageId: "m", attempt: 1, ...payload },
});
const preview = (sequence, text, fields) => event("run.output.preview.v1", { call: 1, sequence, text, ...fields });
const status = (phase, fields, id) => event("run.status.v1", { phase, ...fields }, id);
const terminal = (state, runId = "r") => ({ sessionId: "s", eventType: `run.${state}.v1`, payload: { runId } });

test("正文只追加新片段，非正文进度占用序号，重放和旧片段不重复", () => {
  const feed = stream();
  const frames = [status("waiting_model", { call: 1 }, "start"), preview(1, "诸葛亮"),
    status("warning", { code: "KNOWLEDGE_UNAVAILABLE" }, "warning"), preview(3, "向后主")];
  const changes = frames.map(frame => feed.consume(frame));
  assert.equal(changes[1].preview, "诸葛亮");
  assert.deepEqual(changes[2].warnings, ["KNOWLEDGE_UNAVAILABLE"]);
  assert.equal(changes[3].preview, "诸葛亮向后主");
  assert.equal(changes[3].append, "向后主");
  for (const frame of frames) assert.equal(feed.consume(frame), undefined);
  assert.equal(feed.consume(preview(4, "提出三条建议。")).preview, "诸葛亮向后主提出三条建议。");
  assert.equal(feed.consume(preview(5, "。")).preview, "诸葛亮向后主提出三条建议。。");
});

test("模型调用、重试、步骤与任务重领分开预览，旧事件不能回滚", () => {
  const feed = stream();
  feed.consume(preview(1, "草稿", { stepId: "a" }));
  const retry = status("retrying_model", { call: 1, stepId: "a" }, "retry");
  assert.equal(feed.consume(retry).preview, "");
  assert.equal(feed.consume(preview(3, "重试", { call: 2, stepId: "a" })).preview, "重试");
  assert.equal(feed.consume(retry), undefined);
  assert.equal(feed.consume(status("tool", { tool: "workspace.read", stepId: "a" })).preview, "重试");
  assert.equal(feed.consume(status("waiting_model", { call: 3, stepId: "a" })).preview, "");
  feed.consume(preview(5, "工具回复", { call: 3, stepId: "a" }));
  assert.equal(feed.consume(status("workflow", { stepId: "b", stepState: "running" })).preview, "");
  assert.equal(feed.consume(preview(6, "旧步骤", { call: 3, stepId: "a" })), undefined);
  assert.equal(feed.consume(preview(7, "新步骤", { call: 4, stepId: "b" })).preview, "新步骤");
  assert.equal(feed.consume(preview(8, "旧调用", { call: 3, stepId: "b" })), undefined);
  assert.equal(feed.consume(preview(9, "下一轮", { call: 5, stepId: "b" })).preview, "下一轮");
  assert.equal(feed.consume(preview(1, "新尝试", { attempt: 2 })).preview, "新尝试");
  assert.equal(feed.consume(preview(10, "旧尝试")), undefined);
  assert.equal(feed.identify(run), undefined);
  assert.deepEqual(feed.identify({ ...run, attempt: 3 }).warnings, []);
  assert.equal(feed.consume(preview(1, "重领后", { attempt: 3 })).preview, "重领后");
});

test("按会话、消息和运行匹配，完整快照覆盖预览，旧协议分块和重复终态无效", () => {
  const feed = stream();
  assert.equal(feed.consume(terminal("completed", "other")), undefined);
  assert.equal(feed.consume({ ...preview(1, "其他会话"), sessionId: "x" }), undefined);
  assert.equal(feed.consume(preview(1, "上一条消息", { messageId: "x" })), undefined);
  feed.consume(preview(1, "预览"));
  assert.equal(feed.consume(preview(2, "其他运行", { runId: "x" })), undefined);
  assert.equal(feed.consume(terminal("canceled", "x")), undefined);
  assert.equal(feed.consume(event("run.output.snapshot.v1", { text: "最终正文" })).preview, "最终正文");
  assert.equal(feed.consume(preview(2, "迟到")), undefined);
  assert.equal(feed.consume(event("run.output.delta.v1", { text: "最终正文" })), undefined);
  assert.deepEqual(feed.consume(terminal("completed")).finish, { id: "r", state: "succeeded", output: "最终正文" });
  assert.equal(feed.consume(terminal("completed")), undefined);
});

test("空快照保留预览，长回答和失败立即查询详情，已恢复的会话可直接取消", () => {
  const feed = stream(run);
  feed.consume(preview(1, "已有内容"));
  assert.equal(feed.consume(event("run.output.snapshot.v1", { text: null })).preview, "已有内容");
  assert.equal(feed.consume(terminal("completed")).reconcile, true);
  assert.equal(stream(run).consume(terminal("completed")).reconcile, true);
  assert.equal(stream(run).consume(terminal("failed")).finish.state, "failed");
  const restored = stream({ ...run, attempt: 2 });
  assert.equal(restored.consume(preview(1, "旧轮次")), undefined);
  assert.equal(restored.consume(terminal("canceled")).finish.state, "canceled");
});

test("实时预览按偏移纠正重复、缺失、跨调用和滑动窗口，终态优先", () => {
  const feed = stream(run);
  const chunk = (sequence, offset, text, checkpoint = false, call = 1) =>
    feed.consume(event("run.output.preview.v2", {sequence,offset,text,checkpoint,call}));
  assert.equal(chunk(1,0,"A",true).preview,"A");
  assert.equal(chunk(2,1,"🌏").preview,"A🌏");
  assert.equal(chunk(3,5,"D"),undefined);
  assert.equal(chunk(4,0,"A🌏BCD",true).preview,"A🌏BCD");
  assert.equal(chunk(5,3,"BCDE",true).append,"E");
  assert.equal(chunk(1,0,"A",true),undefined);
  assert.equal(chunk(6,100,"末尾",true).preview,"末尾");
  assert.equal(chunk(7,102,"!",false).preview,"末尾!");
  assert.equal(chunk(8,0,"新轮次",true,2).preview,"新轮次");
  assert.equal(feed.consume(status("waiting_model",{call:2})),undefined);
  assert.equal(feed.consume(event("run.panel.changed.v1",{panel:"files"})).panel,"files");
  assert.equal(feed.consume(event("run.output.snapshot.v1",{text:"最终"})).preview,"最终");
  assert.equal(chunk(9,3,"迟到",false,2),undefined);
});
