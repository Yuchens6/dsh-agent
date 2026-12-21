import {defaultPolicy} from "./memory.mjs";
import {applicationError} from "./application.mjs";
export const toolNames = { "project.objects":"项目对象与草稿", "teaching.design":"教学设计与核验", "memory": "个人记忆", "ppt.workflow": "PPT Workflow 生产流程", "image.inspect": "看图并分析排版", "image.generate": "生成图片", "presentation.create": "生成可编辑 PPT", "workspace.list": "列举文件", "workspace.read": "读取文件", "workspace.write": "写入文件", "presentation.export": "生成 PPTX 草稿", "knowledge.search": "知识检索", "skill": "加载技能", "skill.resource": "读取技能资料", "attachment.read": "读取文档附件" };
export const phaseNames = { queued: "任务已接收，正在排队", preparing: "正在准备上下文", waiting_model: "模型思考中", tool: "正在使用工具", retrying_model: "模型重试中" };
export const knowledgeWarnings = {
  KNOWLEDGE_SOURCES_FILTERED: "部分或全部知识库未授权或不可用，已从本次可用工具中过滤；对话可以继续。",
  KNOWLEDGE_FORBIDDEN: "无权访问该知识库，检索已拒绝；智能体将说明限制或继续回答。",
  KNOWLEDGE_UNAVAILABLE: "知识库服务暂不可用，本次无法获取相关证据；对话可以继续。",
  KNOWLEDGE_INVALID_REQUEST: "知识检索参数无效，智能体可以调整参数或说明限制。",
};
export function latestDefinitions(items) {
  const result = new Map();
  for (const item of items) if (!result.has(item.id) || result.get(item.id).version < item.version) result.set(item.id, item);
  return [...result.values()];
}
export function newDraft(base, metadata) {
  return { slug: metadata?.slug ?? "", expectedVersion: metadata?.version ?? 0,
    base: metadata?.base ?? { id: base.id, version: base.version }, name: metadata ? base.name : base.name + " · 自定义",
    description: base.description, systemPrompt: base.systemPrompt, tools: [...base.tools], skills: metadata ? structuredClone(base.skills) : [],
    skillLibrary: metadata || base.application || base.objectPolicy ? structuredClone(base.skillLibrary ?? { mode: "auto" }) : { mode: "selected", skills: [] },
    ...(base.objectPolicy ? {objectPolicy:structuredClone(base.objectPolicy)} : {}),
    ...(base.application ? {application:structuredClone(base.application)} : {}),
    ...(base.memory ? { memory: {...defaultPolicy(),...structuredClone(base.memory)} } : {}),
    ...(base.workflow ? { workflow: structuredClone(base.workflow) } : {}) };
}
export function validateDraft(draft, base) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(draft.slug) || draft.slug.length > 48) return "标识请使用不超过 48 位的小写字母、数字和短横线。";
  if (!draft.name.trim() || draft.name.length > 100) return "请填写 1–100 字的名称。";
  if (!draft.systemPrompt.trim() || draft.systemPrompt.length > 16000) return "系统提示词需为 1–16000 字符。";
  if (draft.description.length > 1000) return "描述不能超过 1000 字符。";
  if (draft.memory?.enabled) {
    const { mode, categories, exclude, expirationDays } = draft.memory;
    if (mode === "strict" && !categories.length) return "严格记忆模式需要至少一个分类。";
    if (categories.length > 20 || new Set(categories.map(c => c.name.trim().toLowerCase())).size !== categories.length ||
      categories.some(c => !/^[\p{L}\p{N}._-]{1,64}$/u.test(c.name.trim()) || !Number.isInteger(c.priority) || c.priority < 1 || c.priority > 10))
      return "请检查记忆分类，名称不能重复，优先级为 1 到 10。";
    if (exclude.length > 20 || exclude.some(v => v.length > 80)) return "最多 20 条忽略内容，每条不超过 80 个字符。";
    if (expirationDays !== null && (!Number.isInteger(expirationDays) || expirationDays < 1 || expirationDays > 3650))
      return "过期天数可留空，或填写 1 到 3650 之间的整数。";
  }
  if (draft.tools.some(tool => !base.tools.includes(tool))) return "工具不能超出来源模板的授权。";
  if (draft.skillLibrary && !["auto", "selected", "off"].includes(draft.skillLibrary.mode)) return "请选择有效的技能库使用方式。";
  if (draft.skillLibrary?.mode === "selected") {
    const refs = draft.skillLibrary.skills;
    if (!Array.isArray(refs) || refs.length > 20) return "一个智能体最多选择 20 个技能库技能。";
    const ids = new Set();
    for (const ref of refs) {
      if (typeof ref.id !== "string" || !ref.id || !Number.isInteger(ref.version) || ref.version < 1 || ids.has(ref.id)) return "请选择不重复的有效技能版本。";
      ids.add(ref.id);
    }
  }
  if (draft.skills.length > 10) return "一个智能体最多接入 10 个技能。";
  const names = new Set();
  for (const skill of draft.skills) {
    const name = skill.name ?? skill.id;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 128 || names.has(name)) return "技能名称须为唯一的小写英文短横线名称。";
    names.add(name);
    if (!skill.instructions.trim() || skill.instructions.length > 8000) return "每个技能正文需为 1–8000 字符。";
    if (skill.description?.length > 1000) return "技能描述不能超过 1000 字符。";
  }
  if (draft.workflow) {
    const steps = draft.workflow.steps;
    if (!steps.length || steps.length > 8) return "工作流需要 1–8 个步骤。";
    if (steps.reduce((n, step) => n + step.maxTurns, 0) > base.execution.maxTurns) return `步骤调用总数不能超过模板预算 ${base.execution.maxTurns}。`;
    const ids = new Set();
    for (const [i, step] of steps.entries()) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(step.id) || ids.has(step.id)) return "步骤标识须唯一，且仅包含英文字母、数字、短横线或下划线。";
      ids.add(step.id);
      if (!Number.isInteger(step.maxTurns) || step.maxTurns < 1) return "每个步骤至少分配 1 次模型调用。";
      if (!step.instructions.trim() || step.instructions.length > 4000 || draft.systemPrompt.length + step.instructions.length + 64 > 16000) return "步骤提示词长度超出范围。";
      if(step.whenPreviousEquals && (!i || step.whenPreviousContains || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(step.whenPreviousEquals.key)
        || !step.whenPreviousEquals.value || step.whenPreviousEquals.value.length>200))return "请填写有效的 JSON 字段名和匹配字符串";
      if (step.whenPreviousContains?.length > 200 || i === 0 && step.whenPreviousContains) return "首步不能设置前序条件；条件最长 200 字符。";
      if (step.tools.some(tool => !draft.tools.includes(tool))) return "步骤使用了智能体未启用的工具。";
    }
  }
  return applicationError(draft);
}
export function parseFrames(buffer) {
  const frames = []; let boundary;
  buffer = buffer.replaceAll("\r\n", "\n");
  while ((boundary = buffer.indexOf("\n\n")) >= 0) {
    const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
    const lines = frame.split("\n"); const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (data) frames.push({ id: lines.find(line => line.startsWith("id:"))?.slice(3).trim(), event: JSON.parse(data) });
  }
  return { frames, buffer };
}
