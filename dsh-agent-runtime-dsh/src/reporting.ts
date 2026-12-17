import type { ModelGate, Permit } from "./model-gate.js";
import { previewWindow } from "./preview-window.js";
import { setTimeout as pause } from "node:timers/promises";
import type { ClaimedRun } from "@dsh-agent/contracts";
import { RuntimeError, type RuntimeClient } from "./client.js";
import type { UsageReporter } from "./usage.js";
import type { ProgressReporter } from "./progress.js";

export function createReporters(client: RuntimeClient, claim: ClaimedRun, signal: AbortSignal, checkLimits: () => void, gate?: ModelGate, lost = () => {}) {
  let modelStarted = false;
  const persistUsage: UsageReporter = async report => {
    if(report.phase==="started")modelStarted=true;
    for (let attempt = 0; ; attempt++) {
      // 终态计量不使用执行取消信号；补记用量不会恢复执行权限。
      if (report.phase === "started") { checkLimits(); signal.throwIfAborted(); }
      try { await client.usage(claim, report, report.phase === "started" ? signal : undefined); return; }
      catch (error) {
        if (attempt >= 2 || error instanceof RuntimeError && error.status === 409) throw error;
        await pause(100 * (attempt + 1));
      }
    }
  };
  let release: Permit | undefined;
  async function dispose(actual?: number) {
    const held = release;
    release = undefined;
    await held?.(actual);
  }
  const reportUsage: UsageReporter = async report => {
    if (report.phase === "started") {
      if (release) throw new Error("Overlapping model calls");
      release = await gate?.acquire(signal, lost);
      try { await persistUsage(report); }
      catch (error) { await dispose(0); throw error; }
    } else {
      try { await persistUsage(report); }
      finally { await dispose(report.tokens ? report.tokens.inputTokens + report.tokens.outputTokens : undefined); }
    }
  };
  const window = previewWindow();
  let sequence = 0;
  const reportProgress: ProgressReporter = async report => {
    if (report.kind === "text" && client.preview) {
      checkLimits();
      signal.throwIfAborted();
      const chunk = window(report.call, report.text);
      try { await client.preview(claim, chunk, signal); }
      catch (error) {
        signal.throwIfAborted();
        // Transport loss may omit a preview, never replay a paid call. Fencing is fatal.
        if (error instanceof RuntimeError && [400, 401, 403, 409].includes(error.status)) throw error;
      }
      return;
    }
    const current = ++sequence;
    for (let attempt = 0; ; attempt++) {
      checkLimits(); signal.throwIfAborted();
      try { await client.progress(claim, current, report, signal); return; }
      catch (error) {
        if (attempt >= 2 || error instanceof RuntimeError && error.status >= 400 && error.status < 500) throw error;
        await pause(100 * (attempt + 1), undefined, { signal });
      }
    }
  };
  return { reportUsage, reportProgress, dispose, started: () => modelStarted };
}
