import { z } from "zod";
import { canSearchTeaching, AgentDefinition, KnowledgeSources, SkillReference } from "@dsh-agent/contracts";

// Bind resources by catalogue reference only. A settings file is never a prompt or a tool definition.
const bindings=z.object({
  version:z.number().int().positive(),
  skills:z.array(SkillReference).max(20).refine(items=>new Set(items.map(i=>i.id)).size===items.length),
  knowledgeSources:KnowledgeSources.shape.sourceIds
}).strict();

export function bindTeachingResources(template, input) {
  const refs=bindings.parse(input);
  const preset=AgentDefinition.parse(template);
  const evidence=preset.workflow?.steps.find(canSearchTeaching);
  if (!evidence || !preset.tools.includes("teaching.design") || preset.skills.length ||
      preset.tools.includes("knowledge.search") || preset.knowledgeSources) throw Error("Expected an unbound teaching template");
  if(refs.version<preset.version) throw Error("请选择不低于模板版本的未发布版本号");
  preset.version=refs.version;
  preset.skillLibrary=refs.skills.length ? {mode:"selected",skills:refs.skills} : {mode:"off"};
  if (refs.knowledgeSources.length) {
    preset.tools.push("knowledge.search");
    preset.knowledgeSources=refs.knowledgeSources;
    evidence.tools.push("knowledge.search");
    evidence.instructions+=" 当教师要求检索或已核验依据不足时，使用 knowledge_search 查找候选资料。教材范围由服务端注入。按文档、版本、页码和原文列出候选，请教师核验。只允许引用教学工具返回的已核验证据编号。";
  }
  return AgentDefinition.parse(preset);
}
