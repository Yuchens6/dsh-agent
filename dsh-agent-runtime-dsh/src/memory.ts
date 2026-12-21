import type { AgentToolCall, ExecutionInput } from "@dsh-agent/contracts";
export function allowedTool(input: ExecutionInput, call: AgentToolCall) {
  return call.tool === "memory" ? input.definition.memory?.enabled === true && call.arguments.action !== "recall"
    : input.definition.tools.includes(call.tool);
}
