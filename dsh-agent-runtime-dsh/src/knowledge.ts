import { ExecutionInput } from "@dsh-agent/contracts";

// Per-run narrowing only. Never mutate the published definition or grant new permissions.
export function restrictKnowledge(input: ExecutionInput, allowed: string[]): ExecutionInput {
  if (allowed.some(id => !input.definition.knowledgeSources?.includes(id))) throw new Error("Unexpected knowledge source");
  const copy = structuredClone(input), definition = copy.definition;
  if (allowed.length) definition.knowledgeSources = allowed;
  else {
    delete definition.knowledgeSources;
    definition.tools = definition.tools.filter(tool => tool !== "knowledge.search");
    for (const step of definition.workflow?.steps ?? []) step.tools = step.tools.filter(tool => tool !== "knowledge.search");
  }
  return ExecutionInput.parse(copy);
}
