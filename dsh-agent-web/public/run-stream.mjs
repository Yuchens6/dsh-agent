import { knowledgeWarnings, phaseNames, toolNames } from "./model.mjs";

const terminal = new Map([
  ["run.completed.v1", "succeeded"], ["run.failed.v1", "failed"], ["run.canceled.v1", "canceled"],
]);
const stepNames = { running: "进行中", skipped: "已跳过", succeeded: "完成" };

// One instance per submitted message, retained across SSE reconnects and cursor expiry.
export function createRunStream(sessionId, messageId, initial) {
  let runId = initial?.id, attempt = initial?.attempt ?? 0, sequence = 0, call = 0, stepId;
  let preview = "", base = 0, snapshot, ended = false;
  const seen = new Set(), previousSteps = new Set(), warnings = new Set();

  function advance(next) {
    if (next <= attempt) return;
    attempt = next;
    base = sequence = call = 0;
    stepId = undefined;
    previousSteps.clear();
    seen.clear();
    warnings.clear();
    preview = "";
  }

  function identify(run) {
    if (run.sessionId !== sessionId || run.messageId !== messageId || (runId && run.id !== runId) || run.attempt < attempt) return;
    runId = run.id;
    const newer = run.attempt > attempt;
    advance(run.attempt);
    return { runId, ...(newer ? { preview, warnings: [], progress: phaseNames.preparing } : {}) };
  }

  function consume({ eventType, sessionId: session, eventId, payload: p }) {
    if (ended || session !== sessionId || !p?.runId || (runId && p.runId !== runId)) return;
    // Terminal events only carry runId. Never bind to an unrelated run from session replay.
    const state = terminal.get(eventType);
    if (state) {
      if (!runId || (p.messageId && p.messageId !== messageId)) return;
      ended = true;
      if (state === "succeeded" && typeof snapshot !== "string") {
        return { reconcile: true, progress: "执行完成，正在获取完整回答" };
      }
      return { finish: { id: runId, state, output: snapshot } };
    }
    // Legacy delta events replay the entire result in chunks after the snapshot.
    if (!["run.panel.changed.v1", "run.output.preview.v2", "run.status.v1", "run.output.preview.v1", "run.output.snapshot.v1"].includes(eventType) ||
        p.messageId !== messageId || p.attempt < attempt || snapshot !== undefined || (eventId && seen.has(eventId))) return;
    runId = p.runId;
    const newer = p.attempt > attempt;
    advance(p.attempt);
    const live = eventType === "run.output.preview.v2";
    if (!live && eventId) seen.add(eventId);
    const change = { runId, ...(newer ? { warnings: [], progress: phaseNames.preparing } : {}) };
    if (eventType === "run.panel.changed.v1") return { ...change, panel: p.panel, preview };
    if (eventType === "run.output.snapshot.v1") {
      snapshot = p.text;
      // A null snapshot means the full answer must be read from the run endpoint.
      preview = snapshot ?? preview;
      return { ...change, preview, progress: "正在同步最终回答" };
    }
    const text = live || eventType === "run.output.preview.v1";
    // Sequence includes non-text progress reports, so gaps are expected.
    if ((text && p.sequence <= sequence) || (p.call !== undefined && p.call < call) || previousSteps.has(p.stepId)) return;
    if (p.stepId && p.stepId !== stepId && (text || p.phase === "waiting_model" || p.stepState === "running")) {
      if (stepId) previousSteps.add(stepId);
      stepId = p.stepId;
      base = 0; preview = "";
    }
    if (p.call > call || p.phase === "retrying_model") {
      call = p.call ?? call;
      base = 0; preview = "";
    }
    if (text) {
      if (live) {
        const end = base + preview.length;
        if (!p.checkpoint && p.offset !== end) return;
        if (p.checkpoint && (p.offset > end || p.offset < base)) {
          base = p.offset;
          preview = "";
        }
        const overlap = base + preview.length - p.offset;
        if (overlap > p.text.length || (overlap && !preview.endsWith(p.text.slice(0, overlap)))) return;
        p = { ...p, text: p.text.slice(overlap) };
      }
      sequence = p.sequence;
      const append = preview.length > 0;
      preview += p.text;
      return { ...change, preview, append: append ? p.text : undefined, progress: base ? "正在生成回答，已恢复最近片段" : "正在生成回答" };
    }
    if (p.phase === "warning") {
      if (Object.hasOwn(knowledgeWarnings, p.code)) warnings.add(p.code);
      return { ...change, preview, warnings: [...warnings] };
    }
    // Reliable status and transient text can arrive in either order.
    if (preview && (["preparing", "waiting_model", "queued"].includes(p.phase) || p.stepState === "running")) return;
    const progress = p.phase === "workflow" ? `步骤 ${p.stepId} · ${stepNames[p.stepState] ?? p.stepState}` :
      (phaseNames[p.phase] ?? p.phase) + (p.tool ? ` · ${toolNames[p.tool] ?? p.tool}` : "");
    return { ...change, preview, progress };
  }
  return { identify, consume };
}
