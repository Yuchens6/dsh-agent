import { allowedTool } from "./memory.js";
import type { ModelGate } from "./model-gate.js";
import { createReporters } from "./reporting.js";
import { observed, diagnostic, observeQueueWait } from "@dsh-agent/observability";
import { setTimeout as pause } from "node:timers/promises";
import type { ClaimedRun, ExecutionInput, AgentToolCall, AgentToolResult, FinishRun } from "@dsh-agent/contracts";
import { RuntimeError, type RuntimeClient } from "./client.js";
import type { UsageReporter } from "./usage.js";
import type { ProgressReporter } from "./progress.js";
import { restrictKnowledge } from "./knowledge.js";
import { MODEL_OUTPUT_MAX_CHARS } from "@dsh-agent/contracts";
export type Executor = (input: ExecutionInput, tool: (call: AgentToolCall, toolSignal?: AbortSignal) => Promise<AgentToolResult>, signal: AbortSignal, reportUsage?: UsageReporter, reportProgress?: ProgressReporter) => Promise<string>;

interface WorkerOptions { heartbeatMs: number; maxToolCalls: number; modelGate?: ModelGate; toolLimit?: (name: string) => ModelGate | undefined }

export async function executeClaim(client: RuntimeClient, claim: ClaimedRun, execute: Executor, stopping: AbortSignal,
  config: WorkerOptions = { heartbeatMs: 5000, maxToolCalls: 100 }) {
  observeQueueWait((Date.now()-Date.parse(claim.run.createdAt))/1000);
  return observed("agent.run",()=>executeClaimBody(client,claim,execute,stopping,config),{"run.id":claim.run.id,"run.attempt":claim.run.attempt},claim.traceparent);
}
async function executeClaimBody(client: RuntimeClient, claim: ClaimedRun, execute: Executor, stopping: AbortSignal,
  config: WorkerOptions) {
  const canceled = new AbortController();
  let deadline = Date.parse(claim.deadlineAt), leaseEnd = Date.parse(claim.leaseExpiresAt), timedOut = false, lost = false;
  const signal = AbortSignal.any([canceled.signal, stopping]);
  const checkLimits = () => {
    if (Date.now() >= deadline) { timedOut = true; canceled.abort(); }
    else if (Date.now() >= leaseEnd) { lost = true; canceled.abort(); }
  };
  const timer = setInterval(checkLimits, 50);
  const heartbeat = (async () => {
    while (!signal.aborted) {
      let nextHeartbeatMs: number;
      try {
        const renewed = await client.heartbeat(claim, signal);
        leaseEnd = Date.parse(renewed.leaseExpiresAt);
        nextHeartbeatMs = Math.max(50, Math.min(config.heartbeatMs, (leaseEnd - Date.now()) / 3));
      } catch (error) {
        if (signal.aborted) return;
        diagnostic("agent.heartbeat",error,{runId:claim.run.id});
        const transient = error instanceof RuntimeError &&
          (error.code === "DEPENDENCY_UNAVAILABLE" || [408,429,500,502,503,504].includes(error.status));
        if (!transient || Date.now() >= leaseEnd) {
          lost = true;
          canceled.abort();
          return;
        }
        // Only the server can extend the lease. Retry transport/service failures within its last confirmed window.
        nextHeartbeatMs = Math.min(1000, Math.max(50,(leaseEnd-Date.now())/4));
      }
      try { await pause(nextHeartbeatMs, undefined, {signal}); }
      catch { if (signal.aborted) return; throw new Error("Heartbeat timer failed"); }
    }
  })();
  const { reportUsage, reportProgress, started, dispose } = createReporters(client, claim, signal, checkLimits, config.modelGate, () => canceled.abort());
  let result: FinishRun;
  try {
    let input = await client.input(claim, signal,"native");
    if (input.runId !== claim.run.id || input.context.messageId !== claim.run.messageId || input.context.sessionId !== claim.run.sessionId) throw new Error("Input mismatch");
    deadline = Math.min(deadline, Date.now() + input.definition.execution.timeoutSeconds * 1000);
    checkLimits();
    signal.throwIfAborted();
    // Fetch only after admission. Never persist recalled facts in the run input,
    // or reuse a previous turn's permissions when the child stays warm.
    if (input.definition.memory?.enabled) {
      const recall = await client.tool(claim, {tool:"memory",arguments:{action:"recall"}}, signal);
      if (recall.tool !== "memory") throw new Error("Unexpected memory response");
      input = recall.result.status === "ok" ? {...input,recalledMemories:recall.result.items}
        : {...input,definition:{...input.definition,memory:undefined},recalledMemories:undefined};
    }
    let toolCalls = 0, toolActive = false;
    const tool: Parameters<Executor>[1] = async (call, toolSignal) => {
      checkLimits();
      signal.throwIfAborted();
      if (toolActive || ++toolCalls > config.maxToolCalls || !allowedTool(input, call)) { canceled.abort(); throw new RuntimeError("TOOL_DENIED"); }
      toolActive = true;
      try {
        const active = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
        const result = await observed("agent.tool", async () => {
          const release = await config.toolLimit?.(call.tool)?.acquire(active, () => canceled.abort());
          try {
            active.throwIfAborted();
            return await client.tool(claim, call, active);
          } finally { await release?.(); }
        }, { "tool.name": call.tool });
        if (["workspace.write", "presentation.export", "presentation.create", "image.generate", "ppt.workflow", "courseware.build"].includes(result.tool) && !("error" in result)) {
          await reportProgress({ kind: "files" });
        }
        if (result.tool === "knowledge.search" && "error" in result.result)
          await reportProgress({ kind: "warning", code: result.result.error.code });
        return result;
      }
      catch (error) { canceled.abort(); throw error; }
      finally { toolActive = false; }
    };
    if (input.definition.tools.includes("knowledge.search")) {
      let sources: string[], unavailable = false;
      try { sources = (await client.knowledgeSources(claim, signal)).sourceIds; }
      catch (error) {
        signal.throwIfAborted();
        // A temporarily unavailable read service disables retrieval, not the user's entire conversation.
        if (!(error instanceof RuntimeError) || !(error.code === "DEPENDENCY_UNAVAILABLE" || [429, 500, 502, 503, 504].includes(error.status))) throw error;
        sources = []; unavailable = true;
        await reportProgress({ kind: "warning", code: "KNOWLEDGE_UNAVAILABLE" });
      }
      if (!unavailable && sources.length < input.definition.knowledgeSources!.length)
        await reportProgress({ kind: "warning", code: "KNOWLEDGE_SOURCES_FILTERED" });
      input = restrictKnowledge(input, sources);
    }
    let output:string;
    try{output=await execute(input, tool, signal, reportUsage, reportProgress);}
    catch(error){
      if(!(error instanceof RuntimeError) || error.code!=="NATIVE_HISTORY_REQUIRED" || input.context.historyMode!=="native" || toolCalls || started())throw error;
      const full=await client.input(claim,signal,"full");
      const pin = input.context.binding, restored = full.context.binding;
      if (full.runId !== claim.run.id || full.context.historyMode === "native" || full.context.sessionId !== claim.run.sessionId ||
          full.context.messageId !== claim.run.messageId || restored.workspaceId !== pin.workspaceId ||
          restored.agentDefinitionId !== pin.agentDefinitionId || restored.agentDefinitionVersion !== pin.agentDefinitionVersion)
        throw new Error("Invalid history bootstrap");
      input={...input,context:full.context};
      output=await execute(input,tool,signal,reportUsage,reportProgress);
    }
    checkLimits();
    signal.throwIfAborted();
    if (!output || output.length > MODEL_OUTPUT_MAX_CHARS || !output.isWellFormed() || output.includes("\0")) throw new Error("Invalid output");
    result = { ...claim.lease, state: "succeeded", output };
  } catch (error) { diagnostic("agent.run",error,{runId:claim.run.id}); result = { ...claim.lease, state: "failed", failureCode: timedOut ? "TIMEOUT" : error instanceof RuntimeError && error.code === "MODEL_OUTPUT_LIMIT" ? "MODEL_OUTPUT_LIMIT" : error instanceof RuntimeError && error.status === 429 ? "QUOTA_EXCEEDED" : "EXECUTION_FAILED" }; }
  finally { clearInterval(timer); canceled.abort(); await dispose(); await heartbeat; }
  if (lost || stopping.aborted) return; // 不宣称进程之外的远程写操作已清空，不发送 release 确认。
  for (let attempt = 0; attempt < 3 && Date.now() < leaseEnd && Date.now() < Date.parse(claim.deadlineAt); attempt++) {
    try { await client.finish(claim, result); return; }
    catch (error) { if (error instanceof RuntimeError && error.status === 409) return; }
    await pause(200 * (attempt + 1)); // 只重传同一终态，不重跑模型或工具。
  }
}
