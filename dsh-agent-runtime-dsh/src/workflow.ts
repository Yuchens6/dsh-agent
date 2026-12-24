import WorkingDirectory from "@deepseek-ai/dsh-working-directory";
import SandboxPolicy from "@deepseek-ai/dsh-sandbox-policy";
import LocalSandbox from "@deepseek-ai/dsh-sandbox-local";
import LocalSubprocess from "@deepseek-ai/dsh-subprocess-local";
import LocalFs from "@deepseek-ai/dsh-fs-local";
import PtcRuntime from "@deepseek-ai/dsh-ptc-runtime-node";
import SessionProjections from "@deepseek-ai/dsh-session-projection";
import * as NativeTools from "@deepseek-ai/dsh-tool-executor-native";
import { randomUUID } from "node:crypto";
import { Context } from "@deepseek-ai/cordis";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import AgentLoop from "@deepseek-ai/dsh-agent-loop";
import LlmRuntime from "@deepseek-ai/dsh-llm";
import SessionStore, { SessionId } from "@deepseek-ai/dsh-session";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import ToolRuntime from "@deepseek-ai/dsh-tools";
import SubagentRuntime, { type SubagentResult } from "@deepseek-ai/dsh-subagent";
import WorkflowPtc from "@deepseek-ai/dsh-workflow-ptc";
import { ExecutionInput, type WorkflowStep } from "@dsh-agent/contracts";
import { runEngine, NativeEngineHost } from "./engine.js";
import { NO_MATCHING_CONTINUATION } from "@dsh-agent/contracts";
import { RuntimeError } from "./client.js";

// Trusted deployment code. Prompts and model outputs are data, never script source.
// Sequencing and conditions execute in the official DSH workflow engine.
const script = `
let previousOutput = args.resume;
let paused = false;
let executed = false;
let index = -1;
for (const step of args.steps) {
  index++;
  if (paused || index < args.startAt) {
    log(JSON.stringify({ stepId: step.id, state: "skipped" }));
    continue;
  }
  let matches = step.whenPreviousContains === undefined || (previousOutput ?? "").includes(step.whenPreviousContains);
  if (step.whenPreviousEquals) {
    const rule = step.whenPreviousEquals;
    try {
      const data = JSON.parse(previousOutput);
      matches = data !== null && typeof data === "object" && !Array.isArray(data) && data[rule.key] === rule.value;
    } catch { matches = false; }
  }
  if (!matches && !(args.rework && index === args.startAt)) {
    log(JSON.stringify({ stepId: step.id, state: "skipped" }));
    continue;
  }
  const output = await agent(JSON.stringify({ stepId: step.id, previousOutput }), { label: step.id });
  if (typeof output !== "string" || !output) throw new Error("Step failed");
  executed = true;
  paused = output[0] === "P";
  previousOutput = output.slice(1);
}
return !executed && args.resume !== null ? args.noMatch : previousOutput;
`;

export function stepInput(input: ExecutionInput, step: WorkflowStep): ExecutionInput {
  const { workflow: _workflow, application: _application, objectPolicy: _policy, ...definition } = input.definition;
  const allowed=step.access?.skillIds;
  const permits=(skill:{id:string})=>!allowed || allowed.includes(skill.id);
  return ExecutionInput.parse({ ...input, skillLibrary:input.skillLibrary?.filter(permits),
    recalledMemories:step.access?.memory===false?undefined:input.recalledMemories,
    definition: { ...definition, skills:definition.skills.filter(permits),
    memory:step.access?.memory===false?undefined:definition.memory,
    systemPrompt: definition.systemPrompt + "\n\nApproved workflow step:\n" + step.instructions,
    tools: step.tools, execution: { ...definition.execution, maxTurns: step.maxTurns } },
    context: input.context });
}

// Identity-scoped tools and accounting bridge, not a second workflow scheduler.
export const runNativeWorkflow = async (...args:[...Parameters<typeof runEngine>,host?:NativeEngineHost]):Promise<string> => {
  const [input,adapter,tool,signal,maxToolCalls,reportUsage=async()=>{},reportProgress=async()=>{},consumeTool=()=>{},attachments,persistence,,host]=args;
  const workflow = input.definition.workflow!;
  const continuation=input.continuation;
  const startAt=continuation?workflow.steps.findIndex(s=>s.id===continuation.stepId):0;
  if(startAt<0 || continuation && !input.definition.tools.includes("teaching.design"))throw new Error("Invalid workflow continuation");
  // Bootstrap every possibly used step before emitting workflow progress or
  // invoking any model. A later missing step must never replay earlier effects.
  await (host??new NativeEngineHost()).requireHistory(input,persistence,workflow.steps.map(step=>"workflow-"+step.id));
  const ctx = new Context(), stop = new AbortController();
  const runSignal = AbortSignal.any([signal, stop.signal]);
  let pending = Promise.resolve(), callOffset = 0, tools = 0;
  let modelLimit: RuntimeError | undefined;
  const seen = new Set<string>();
  const observe = (report: Parameters<typeof reportProgress>[0]) => {
    pending = pending.then(() => { runSignal.throwIfAborted(); return reportProgress(report); });
    void pending.catch(() => stop.abort());
    return pending;
  };
  try {
    await ctx.plugin(LlmRuntime); await ctx.plugin(SessionStore); await ctx.plugin(SessionProjections);
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false });
    await ctx.plugin(ToolRuntime, {}); await ctx.plugin(NativeTools); await ctx.plugin(AgentRegistry);
    await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 });
    await ctx.plugin(SubagentRuntime);
    await ctx.plugin(LocalFs); await ctx.plugin(LocalSubprocess); await ctx.plugin(LocalSandbox);
    await ctx.plugin(SandboxPolicy, { mode: "read-only" }); await ctx.plugin(WorkingDirectory);
    // Workflow PTC uses the run's AbortSignal for its deadline, including nested waits.
    await ctx.plugin(PtcRuntime);
    ctx.effect(() => ctx.subagents.registerProvider({
      name: "platform-preset", inheritsParentContext: false,
      capabilities: { outputSchema: false, depthLimit: false, agentOptions: false, agentPreset: false },
      async start(request) {
        await pending; runSignal.throwIfAborted();
        const text = request.prompt.map(block => block.type === "text" ? block.text : "").join("");
        const data = JSON.parse(text) as { stepId: string; previousOutput: string | null };
        const step = workflow.steps.find(s => s.id === data.stepId);
        if (!step || seen.has(step.id) || request.agentOptions) throw new Error("Unapproved workflow invocation");
        seen.add(step.id);
        const childStop = new AbortController();
        const childSignal = AbortSignal.any([runSignal, request.signal, childStop.signal]);
        const result: Promise<SubagentResult> = (async (): Promise<SubagentResult> => {
          await observe({ kind: "workflow", stepId: step.id, state: "running" });
          let calls = 0, paused = false;
          const output = await (host?.run ?? runEngine)(stepInput(input, step), adapter, async (call, toolSignal) => {
            if (call.tool === "memory" ? !input.definition.memory?.enabled : !step.tools.includes(call.tool)) throw new Error("Step tool denied");
            const response=await tool(call,toolSignal);
            if(response.tool==="teaching.design" && response.result.pause)paused=true;
            return response;
          }, childSignal, maxToolCalls, async value => {
            if (value.call > step.maxTurns || callOffset + value.call > input.definition.execution.maxTurns) throw new Error("Model budget exceeded");
            calls = Math.max(calls, value.call);
            await reportUsage({ ...value, call: callOffset + value.call });
          }, value => observe("call" in value ? { ...value, call: callOffset + value.call } : value), () => {
            if (++tools > maxToolCalls) throw new Error("Workflow tool budget exceeded");
            consumeTool();
          },attachments,persistence?{...persistence,namespace:"workflow-"+step.id}:undefined,data.previousOutput ?? undefined);
          childSignal.throwIfAborted();
          await observe({ kind: "workflow", stepId: step.id, state: "succeeded", output });
          callOffset += calls;
          // Only this trusted adapter can prefix the output with a pause marker.
          return { output: [{ type: "text", text: (paused?"P":"N")+output }], stopReason: "completed" };
        })().catch(error => { if (error instanceof RuntimeError && error.code === "MODEL_OUTPUT_LIMIT") modelLimit = error;
          return { output: [], stopReason: childSignal.aborted ? "aborted" : "error" }; });
        return { id: SessionId(randomUUID()), localAgent: undefined, result,
          async dispose() { childStop.abort(); await result; } };
      },
    }));
    await ctx.plugin(WorkflowPtc, { provider: "platform-preset", maxConcurrentAgents: 1,
      maxTotalAgents: workflow.steps.length, maxItemsPerCall: 8, syncTimeoutMs: 1000 });
    ctx.on("workflow/log", (_info, message) => {
      const data = JSON.parse(message) as { stepId: string; state: string };
      if (data.state !== "skipped" || !workflow.steps.some(s => s.id === data.stepId) || seen.has(data.stepId)) { stop.abort(); return; }
      seen.add(data.stepId);
      void observe({ kind: "workflow", stepId: data.stepId, state: "skipped" });
    });
    const parent = await ctx.agents.create({ sessionId: SessionId(input.runId), signal: runSignal,
      agentOptions: { provider: "deepseek-official", model: input.definition.model.name } });
    try {
      const run = ctx.workflowEngine.start({ meta: { name: "approved-preset", description: "Approved platform workflow" },
        // PTC bindings accept lossless JSON, so absent optional fields must be omitted.
        script, args: { startAt,rework:continuation?.decision==="return",noMatch:NO_MATCHING_CONTINUATION,
          resume:continuation?JSON.stringify(continuation):null, steps: workflow.steps.map(({ id, whenPreviousContains, whenPreviousEquals }) => ({ id,
          ...(whenPreviousEquals === undefined ? {} : { whenPreviousEquals }),
          ...(whenPreviousContains === undefined ? {} : { whenPreviousContains }) })) },
        parent: parent.agent, signal: runSignal });
      try {
        const result = await run.result;
        await pending; runSignal.throwIfAborted();
        if (modelLimit) throw modelLimit;
        if (result.stopReason !== "completed" || typeof result.value !== "string" || !result.value) throw new Error("Native workflow failed");
        return result.value;
      } finally { await run.dispose(); }
    } finally { await parent.dispose(); }
  } finally { stop.abort(); await ctx.fiber.dispose(); }
};
