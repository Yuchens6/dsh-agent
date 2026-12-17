import { createRunStream } from "./run-stream.mjs";
import { readEvents } from "./event-channel.mjs";

export function watchRun({ initial, controller, current, state, api, updateChat, render, safely, csrf, refreshPanels }) {
  const { signal } = controller;
  const sessionId = state.session.id, messageId = state.pending.id;
  const feed = createRunStream(sessionId, messageId, initial);
  let cursor, retries = 0, pollTimer, pollVersion = 0, stepsVersion = 0, reconciling = false;
  const panels = new Map();
  let online = false, reconnectTimer;
  signal.addEventListener("abort", () => {
    clearTimeout(pollTimer);
    clearTimeout(reconnectTimer);
    for (const timer of panels.values()) clearTimeout(timer);
  }, { once: true });
  function invalidate(panel) {
    if (panels.has(panel)) return;
    panels.set(panel, setTimeout(() => {
      panels.delete(panel);
      if (!isCurrent() || !state.runId) return;
      if (panel === "workflow") void refreshSteps(state.runId);
      else refreshPanels(state.runId, panel);
    }, 200));
  }
  const sameMessage = () => current() && state.session?.id === sessionId && state.pending?.id === messageId;
  const isCurrent = () => !signal.aborted && sameMessage();
  async function refreshSteps(id) {
    const version = ++stepsVersion;
    try {
      const wf = await api(`/runs/${id}/workflow`);
      if (!sameMessage() || version !== stepsVersion || state.runId !== id) return;
      state.steps = wf.steps; updateChat();
    } catch { /* Workflow metadata is optional and must not delay the reply. */ }
  }
  function failureText(code) {
    if (code === "MODEL_OUTPUT_LIMIT") return "模型输出达到本次请求的词元上限，任务未完整完成。请检查智能体输出配置或缩小单次任务。";
    return code ? `执行失败：${code}` : "执行失败";
  }
  async function refreshFailure(id) {
    try {
      const run = await api(`/runs/${id}`);
      if (!sameMessage() || state.runId !== id || run.state !== "failed" || !feed.identify(run)) return;
      state.progress = failureText(run.failureCode); updateChat();
    } catch { /* The failure event is authoritative even when details are unavailable. */ }
  }
  function finish(run) {
    if (!isCurrent()) return;
    controller.abort();
    state.running = false; state.preview = "";
    state.progress = run.state === "succeeded" ? "执行完成" : run.state === "canceled" ? "已取消" : failureText(run.failureCode);
    if (run.state === "succeeded" && run.output && !state.messages.some(message => message.replyToMessageId === messageId)) {
      state.messages.push({ role: "assistant", content: run.output, replyToMessageId: messageId });
    }
    render();
    if (run.state === "failed" && !run.failureCode) void refreshFailure(run.id);
    void refreshSteps(run.id);
  }
  async function poll() {
    if (!isCurrent()) return;
    clearTimeout(pollTimer);
    const version = ++pollVersion;
    try {
      const run = state.runId ? await api(`/runs/${state.runId}`) :
        (await api(`/runs?sessionId=${sessionId}&limit=100`)).items.find(value => value.messageId === messageId);
      if (!isCurrent() || version !== pollVersion) return;
      const change = run && feed.identify(run);
      if (change) {
        Object.assign(state, change);
        if (["succeeded", "failed", "canceled"].includes(run.state)) { finish(run); return; }
        updateChat();
        void refreshSteps(run.id);
        refreshPanels(run.id);
      }
    } catch {
      if (isCurrent() && version === pollVersion && reconciling) {
        state.progress = "正在重新获取执行结果"; updateChat();
      }
    }
    if (isCurrent() && version === pollVersion) schedulePoll();
  }
  function schedulePoll() {
    clearTimeout(pollTimer);
    const delay = online && state.runId && !reconciling ? 45000 + Math.random() * 10000 : 3000;
    pollTimer = setTimeout(poll, delay);
  }
  // A very short run can finish between the initial lookup and the first
  // subscription. The latest event then carries only the run id. Verify it
  // against the pending message before accepting any result.
  async function checkTerminal(id) {
    try {
      const run = await api("/runs/" + encodeURIComponent(id));
      if (!isCurrent() || run.id !== id || !["succeeded", "failed", "canceled"].includes(run.state)) return;
      const match = feed.identify(run);
      if (!match) return;
      Object.assign(state, match);
      finish(run);
    } catch { /* Bounded polling still reconciles when the lookup fails. */ }
  }
  function deliver(frame) {
    if (!isCurrent()) return false;
    cursor = frame.id ?? cursor;
    if (!state.runId && frame.event.sessionId === sessionId && frame.event.payload?.runId &&
        ["run.completed.v1", "run.failed.v1", "run.canceled.v1"].includes(frame.event.eventType)) {
      void checkTerminal(frame.event.payload.runId);
      return true;
    }
    if (frame.event.eventType === "workspace.summary.changed.v1") {
      invalidate("files");
      return true;
    }
    const change = feed.consume(frame.event);
    if (!change) return true;
    if (change.finish) { finish(change.finish); return false; }
    const { append, reconcile, panel, ...patch } = change;
    const identified = !state.runId && patch.runId;
    Object.assign(state, patch);
    if (identified) schedulePoll();
    if (panel) invalidate(panel);
    if (frame.event.payload.phase === "workflow") invalidate("workflow");
    updateChat(append);
    if (reconcile) { reconciling = true; void poll(); return false; }
    return true;
  }
  function connect() {
    safely(async () => {
      if (!isCurrent() || reconciling) return;
      try {
        await readEvents({ sessionId, api, csrf, signal, cursor, deliver, connected() {
          if (!isCurrent()) return;
          online = true;
          if (retries) void poll();
          else if (state.runId) schedulePoll();
          retries = 0;
        } });
      } catch (error) {
        if (error.expired) cursor = undefined;
      }
      if (!isCurrent() || reconciling) return;
      online = false;
      state.progress = "事件连接重连中，后台任务继续执行";
      updateChat();
      if (!retries) schedulePoll();
      const backoff = Math.min(1000 * 2 ** retries++, 10000);
      reconnectTimer = setTimeout(connect, backoff * (0.75 + Math.random() * 0.5));
    });
  }
  connect();
  void poll();
}
